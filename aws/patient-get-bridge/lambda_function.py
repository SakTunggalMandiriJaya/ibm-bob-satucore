"""Dedicated SATUSEHAT Sandbox Patient GET bridge.

Separate from the existing MPI lookup and Patient submission Lambdas.
No Patient creation, identity linking, or demographic writes are performed.
"""
import base64
import hashlib
import hmac
import json
import logging
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request

import boto3

API_BASE = "https://api-satusehat-stg.dto.kemkes.go.id"
TOKEN_URL = API_BASE + "/oauth2/v1/accesstoken?grant_type=client_credentials"
MAX_BODY_BYTES = 8192
MAX_RESPONSE_BYTES = 65536
MAX_ASSERTION_TTL = 60
ALLOWED_ROLES = {"tenant_admin", "clinic_admin", "data_manager", "clinician", "reviewer"}
SECRETS = boto3.client("secretsmanager")
DYNAMODB = boto3.client("dynamodb")
LOG = logging.getLogger(__name__)


class ReplayDetected(Exception):
    pass


def response(status, payload):
    return {"statusCode": status, "headers": {"content-type": "application/json", "cache-control": "no-store"},
            "body": json.dumps(payload, separators=(",", ":"))}


def b64url_decode(value):
    if not isinstance(value, str) or not value or not re.fullmatch(r"[A-Za-z0-9_-]+", value) or len(value) % 4 == 1:
        raise ValueError("Invalid assertion")
    raw = base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))
    if b64url_encode(raw) != value:
        raise ValueError("Invalid assertion")
    return raw


def b64url_encode(value):
    return base64.urlsafe_b64encode(value).decode("ascii").rstrip("=")


def read_assertion_secret():
    arn = os.environ.get("BRIDGE_ASSERTION_SECRET_ARN", "").strip()
    if not arn:
        raise ValueError("Assertion secret is not configured")
    value = SECRETS.get_secret_value(SecretId=arn).get("SecretString")
    if not isinstance(value, str) or len(value.encode("utf-8")) < 32:
        raise ValueError("Assertion secret unavailable")
    return value


def read_facility_secret(local_org):
    mapping = json.loads(os.environ["ORGANIZATION_SECRET_MAP"])
    secret_id = mapping.get(local_org) if isinstance(mapping, dict) else None
    if not isinstance(secret_id, str) or not secret_id:
        raise ValueError("Facility credential mapping unavailable")
    raw = SECRETS.get_secret_value(SecretId=secret_id).get("SecretString")
    data = json.loads(raw) if isinstance(raw, str) else {}
    client_id = data.get(os.getenv("SATUSEHAT_CLIENT_ID_KEY", "SATUSEHAT_CLIENT_ID")) or data.get("client_id")
    client_secret = data.get(os.getenv("SATUSEHAT_CLIENT_SECRET_KEY", "SATUSEHAT_CLIENT_SECRET")) or data.get("client_secret")
    if not client_id or not client_secret:
        raise ValueError("Facility credentials incomplete")
    return client_id, client_secret


def parse_body(event):
    raw = event.get("body")
    if not isinstance(raw, str) or not raw:
        raise ValueError("Request body required")
    if event.get("isBase64Encoded") is True:
        raw = base64.b64decode(raw, validate=True).decode("utf-8")
    if len(raw.encode("utf-8")) > MAX_BODY_BYTES:
        raise ValueError("Request body too large")
    value = json.loads(raw)
    if not isinstance(value, dict):
        raise ValueError("JSON object required")
    return value


def verify_assertion(token, secret):
    parts = token.split(".") if isinstance(token, str) else []
    if len(parts) != 3:
        raise ValueError("Invalid assertion")
    header = json.loads(b64url_decode(parts[0]).decode("utf-8"))
    claims = json.loads(b64url_decode(parts[1]).decode("utf-8"))
    if not isinstance(header, dict) or header.get("alg") != "HS256" or header.get("typ") != "JWT" or not isinstance(claims, dict):
        raise ValueError("Unsupported assertion")
    signed = (parts[0] + "." + parts[1]).encode("ascii")
    expected = hmac.new(secret.encode("utf-8"), signed, hashlib.sha256).digest()
    if not hmac.compare_digest(expected, b64url_decode(parts[2])):
        raise ValueError("Invalid assertion signature")
    now = int(time.time())
    issued, expires = claims.get("iat"), claims.get("exp")
    if (not isinstance(issued, int) or isinstance(issued, bool) or not isinstance(expires, int) or isinstance(expires, bool)
        or issued > now + 30 or expires <= now or expires <= issued or expires - issued > MAX_ASSERTION_TTL):
        raise ValueError("Assertion expired")
    required = ("iss", "aud", "purpose", "sub", "tenant_id", "role", "organization_id",
                "satusehat_organization_id", "patient_id", "ihs_hash", "credential_fingerprint", "jti")
    if any(not isinstance(claims.get(k), str) or not claims[k] for k in required):
        raise ValueError("Assertion claims incomplete")
    if claims["iss"] != "satucore-patient-get" or claims["aud"] != "satucore-patient-get-bridge" or claims["purpose"] != "patient_get":
        raise ValueError("Assertion purpose invalid")
    for key in ("ihs_hash", "credential_fingerprint"):
        if not re.fullmatch(r"[0-9a-f]{64}", claims[key]):
            raise ValueError("Assertion digest invalid")
    if claims["role"] not in ALLOWED_ROLES:
        raise ValueError("Role not permitted")
    if not re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}", claims["jti"]):
        raise ValueError("Assertion identifier invalid")
    return claims


def consume_once(jti, expires):
    table = os.environ.get("PATIENT_GET_REPLAY_TABLE", "").strip()
    if not table:
        raise RuntimeError("Patient GET replay protection is not configured")
    try:
        DYNAMODB.put_item(TableName=table, Item={"jti": {"S": jti}, "expires_at": {"N": str(expires)}},
                          ConditionExpression="attribute_not_exists(#jti)", ExpressionAttributeNames={"#jti": "jti"})
    except Exception as exc:
        code = getattr(exc, "response", {}).get("Error", {}).get("Code")
        if code == "ConditionalCheckFailedException":
            raise ReplayDetected() from exc
        raise


def post_form(url, data, timeout):
    request = urllib.request.Request(url, data=data, headers={"content-type": "application/x-www-form-urlencoded", "accept": "application/json"}, method="POST")
    try:
        with urllib.request.urlopen(request, timeout=timeout) as result:
            raw = result.read(16385)
            if len(raw) > 16384:
                raise ValueError("OAuth response too large")
            return result.status, json.loads(raw.decode("utf-8"))
    except urllib.error.HTTPError as exc:
        return exc.code, {}


def minimize_patient(resource, requested_ihs):
    if not isinstance(resource, dict) or resource.get("resourceType") != "Patient" or resource.get("id") != requested_ihs:
        raise ValueError("FHIR Patient identity mismatch")
    names = resource.get("name", [])
    if not isinstance(names, list):
        raise ValueError("FHIR Patient name is malformed")
    safe_names = []
    for item in names:
        if not isinstance(item, dict):
            continue
        row = {}
        if item.get("use") in ("official", "usual"):
            row["use"] = item["use"]
        if isinstance(item.get("text"), str):
            row["text"] = item["text"][:256]
        if isinstance(item.get("given"), list):
            row["given"] = [v[:100] for v in item["given"] if isinstance(v, str)][:8]
        if isinstance(item.get("family"), str):
            row["family"] = item["family"][:100]
        if row:
            safe_names.append(row)
    out = {"resourceType": "Patient", "id": requested_ihs, "name": safe_names}
    if isinstance(resource.get("birthDate"), str) and re.fullmatch(r"\d{4}-\d{2}-\d{2}", resource["birthDate"]):
        out["birthDate"] = resource["birthDate"]
    if resource.get("gender") in ("male", "female", "other", "unknown"):
        out["gender"] = resource["gender"]
    return out


def read_provider_body(stream):
    raw = stream.read(MAX_RESPONSE_BYTES + 1)
    if len(raw) > MAX_RESPONSE_BYTES:
        raise ValueError("FHIR Patient response too large")
    return json.loads(raw.decode("utf-8"))


def lambda_handler(event, context):
    auth = (((event.get("requestContext") or {}).get("authorizer") or {}).get("lambda") or {})
    tenant, user, role = auth.get("tenant_id"), auth.get("user_id"), auth.get("role")
    if not tenant or not user or role not in ALLOWED_ROLES:
        return response(403, {"success": False, "error": "Authorized tenant context is required"})
    headers = {str(k).lower(): str(v) for k, v in (event.get("headers") or {}).items()}
    local_org = headers.get("x-satucore-local-organization-id", "").strip()
    sat_org = headers.get("x-satucore-organization-id", "").strip()
    assertion = headers.get("x-satucore-bridge-assertion", "").strip()
    if not local_org or not sat_org or not assertion:
        return response(403, {"success": False, "error": "Signed Patient GET authorization is required"})
    stage = "request_validation"
    try:
        payload = parse_body(event)
        if set(payload) != {"operation", "patient_id", "ihs_number"} or payload.get("operation") != "patient_get":
            return response(400, {"success": False, "error": "Only the Patient GET operation is accepted"})
        patient_id, ihs = payload.get("patient_id"), payload.get("ihs_number")
        if not isinstance(patient_id, str) or not re.fullmatch(r"[0-9a-fA-F-]{36}", patient_id):
            return response(400, {"success": False, "error": "Valid Patient context is required"})
        if not isinstance(ihs, str) or not re.fullmatch(r"P[0-9]{11}", ihs):
            return response(400, {"success": False, "error": "Valid IHS number is required"})
        stage = "assertion_verification"
        claims = verify_assertion(assertion, read_assertion_secret())
        if (claims["tenant_id"] != tenant or claims["sub"] != user or claims["role"] != role
            or claims["organization_id"] != local_org or claims["satusehat_organization_id"] != sat_org
            or claims["patient_id"] != patient_id
            or not hmac.compare_digest(claims["ihs_hash"], hashlib.sha256(ihs.encode("ascii")).hexdigest())):
            return response(403, {"success": False, "error": "Patient GET authorization context mismatch"})
        stage = "credential_lookup"
        client_id, client_secret = read_facility_secret(local_org)
        fingerprint = hashlib.sha256((client_id + ":" + client_secret).encode("utf-8")).hexdigest()
        if not hmac.compare_digest(fingerprint, claims["credential_fingerprint"]):
            return response(403, {"success": False, "error": "Sandbox credentials do not match selected facility"})
        stage = "replay_protection"
        consume_once(claims["jti"], claims["exp"])
        stage = "oauth"
        form = urllib.parse.urlencode({"client_id": client_id, "client_secret": client_secret}).encode("utf-8")
        token_status, token = post_form(TOKEN_URL, form, 10)
        if not 200 <= token_status < 300 or not isinstance(token, dict) or not isinstance(token.get("access_token"), str):
            return response(502, {"success": False, "stage": "oauth", "upstream_status": token_status, "error": "SATUSEHAT Sandbox OAuth2 failed"})
        stage = "patient_get"
        url = API_BASE + "/fhir-r4/v1/Patient/" + urllib.parse.quote(ihs, safe="")
        request = urllib.request.Request(url, headers={"authorization": "Bearer " + token["access_token"], "accept": "application/fhir+json"}, method="GET")
        try:
            with urllib.request.urlopen(request, timeout=18) as result:
                if result.status != 200:
                    return response(502, {"success": False, "stage": stage, "upstream_status": result.status, "error": "SATUSEHAT Patient GET failed"})
                patient = minimize_patient(read_provider_body(result), ihs)
        except urllib.error.HTTPError as exc:
            if exc.code == 404:
                return response(200, {"success": True, "outcome": "not_found", "patient": None})
            return response(502, {"success": False, "stage": stage, "upstream_status": exc.code, "error": "SATUSEHAT Patient GET failed"})
        return response(200, {"success": True, "outcome": "resource_found", "patient": patient})
    except ReplayDetected:
        return response(409, {"success": False, "error": "Patient GET assertion replay rejected"})
    except (ValueError, KeyError, json.JSONDecodeError):
        return response(400, {"success": False, "error": "Patient GET request or upstream response was invalid"})
    except Exception:
        LOG.exception("Patient GET bridge failed at stage %s", stage)
        return response(502, {"success": False, "stage": stage, "error": "Patient GET bridge failed"})
