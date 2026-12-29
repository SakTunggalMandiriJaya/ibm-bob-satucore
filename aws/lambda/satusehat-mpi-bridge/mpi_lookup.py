import hashlib
import hmac
import json
import logging
import os
import time
import urllib.error
import urllib.parse
import urllib.request

import base64
import boto3
import re

FHIR_PATIENT_URL = "https://api-satusehat-stg.dto.kemkes.go.id/fhir-r4/v1/Patient"
TOKEN_URL = "https://api-satusehat-stg.dto.kemkes.go.id/oauth2/v1/accesstoken?grant_type=client_credentials"
SECRETS = boto3.client("secretsmanager")
DYNAMODB = boto3.client("dynamodb")
MAX_ASSERTION_TTL = 60
MAX_MPI_ENTRIES = 100
MAX_IHS_VALUES = 100
MAX_FHIR_RESPONSE_BYTES = 2_000_000
LOGGER = logging.getLogger(__name__)

class ReplayDetected(Exception):
    """A signed assertion identifier has already been consumed."""

MPI_ROLES = {"tenant_admin", "clinic_admin", "data_manager", "clinician", "reviewer"}
MAX_BODY_BYTES = 16384


def _response(status, payload):
    return {"statusCode": status, "headers": {"content-type": "application/json", "cache-control": "no-store"},
            "body": json.dumps(payload, separators=(",", ":"))}


def _b64url_decode(value):
    if (not isinstance(value, str) or not value
        or not re.fullmatch(r"[A-Za-z0-9_-]+", value)
        or len(value) % 4 == 1):
        raise ValueError("Invalid assertion")
    padded = value + "=" * (-len(value) % 4)
    try:
        decoded = base64.b64decode(padded, altchars=b"-_", validate=True)
    except Exception as exc:
        raise ValueError("Invalid assertion") from exc
    if _b64url_encode(decoded) != value:
        raise ValueError("Invalid assertion")
    return decoded


def _b64url_encode(value):
    return base64.urlsafe_b64encode(value).decode("ascii").rstrip("=")


def _read_assertion_secret():
    arn = os.environ.get("BRIDGE_ASSERTION_SECRET_ARN", "").strip()
    if not arn:
        raise ValueError("Assertion secret is not configured")
    value = SECRETS.get_secret_value(SecretId=arn).get("SecretString")
    if not isinstance(value, str) or len(value.encode("utf-8")) < 32:
        raise ValueError("Assertion secret unavailable")
    return value


def _read_secret(organization_id):
    mapping = json.loads(os.environ["ORGANIZATION_SECRET_MAP"])
    secret_id = mapping.get(organization_id) if isinstance(mapping, dict) else None
    if not isinstance(secret_id, str) or not secret_id:
        raise ValueError("Facility credential mapping unavailable")
    value = SECRETS.get_secret_value(SecretId=secret_id).get("SecretString")
    parsed = json.loads(value) if isinstance(value, str) else {}
    client_id = parsed.get(os.getenv("SATUSEHAT_CLIENT_ID_KEY", "SATUSEHAT_CLIENT_ID")) or parsed.get("client_id")
    client_secret = parsed.get(os.getenv("SATUSEHAT_CLIENT_SECRET_KEY", "SATUSEHAT_CLIENT_SECRET")) or parsed.get("client_secret")
    if not client_id or not client_secret:
        raise ValueError("Facility credentials incomplete")
    return client_id, client_secret


def _json_body(event):
    raw = event.get("body")
    if not isinstance(raw, str) or not raw:
        raise ValueError("Request body required")
    if event.get("isBase64Encoded") is True:
        raw = base64.b64decode(raw, validate=True).decode("utf-8")
    if len(raw.encode("utf-8")) > MAX_BODY_BYTES:
        raise ValueError("Request body too large")
    parsed = json.loads(raw)
    if not isinstance(parsed, dict):
        raise ValueError("JSON object required")
    return parsed


def _post(url, data, headers, timeout):
    request = urllib.request.Request(url, data=data, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read(1_000_000)
            return response.status, json.loads(raw.decode("utf-8"))
    except urllib.error.HTTPError as exc:
        # Do not parse, log or return provider response bodies.
        return exc.code, {}


def _verify_assertion(token, secret):
    parts = token.split(".") if isinstance(token, str) else []
    if len(parts) != 3:
        raise ValueError("Invalid MPI assertion")
    header = json.loads(_b64url_decode(parts[0]).decode("utf-8"))
    claims = json.loads(_b64url_decode(parts[1]).decode("utf-8"))
    if (not isinstance(header, dict) or header.get("alg") != "HS256"
        or header.get("typ") != "JWT" or not isinstance(claims, dict)):
        raise ValueError("Unsupported MPI assertion")
    signed = (parts[0] + "." + parts[1]).encode("ascii")
    expected = hmac.new(secret.encode("utf-8"), signed, hashlib.sha256).digest()
    if not hmac.compare_digest(expected, _b64url_decode(parts[2])):
        raise ValueError("Invalid MPI assertion signature")
    now = int(time.time())
    issued, expires = claims.get("iat"), claims.get("exp")
    if (not isinstance(issued, int) or isinstance(issued, bool)
        or not isinstance(expires, int) or isinstance(expires, bool)
        or issued > now + 30 or expires <= now or expires <= issued
        or expires - issued > MAX_ASSERTION_TTL):
        raise ValueError("MPI assertion expired")
    required = ("iss", "aud", "purpose", "sub", "tenant_id", "role", "organization_id",
                "satusehat_organization_id", "patient_id", "nik_hash", "credential_fingerprint", "jti")
    if any(not isinstance(claims.get(k), str) or not claims[k] for k in required):
        raise ValueError("MPI assertion claims incomplete")
    if claims["iss"] != "satucore-mpi-lookup" or claims["aud"] != "satucore-mpi-lookup-bridge" or claims["purpose"] != "mpi_lookup":
        raise ValueError("MPI assertion purpose invalid")
    for key in ("nik_hash", "credential_fingerprint"):
        value = claims[key]
        if len(value) != 64 or any(c not in "0123456789abcdef" for c in value):
            raise ValueError("MPI assertion digest invalid")
    if claims["role"] not in MPI_ROLES:
        raise ValueError("MPI role not permitted")
    if not re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}", claims["jti"]):
        raise ValueError("MPI assertion identifier invalid")
    return claims


def _consume_assertion_once(jti, expires):
    table_name = os.environ.get("MPI_REPLAY_TABLE", "").strip()
    if not table_name:
        raise RuntimeError("MPI replay protection is not configured")
    try:
        DYNAMODB.put_item(
            TableName=table_name,
            Item={"jti": {"S": jti}, "expires_at": {"N": str(expires)}},
            ConditionExpression="attribute_not_exists(#jti)",
            ExpressionAttributeNames={"#jti": "jti"},
        )
    except Exception as exc:
        response = getattr(exc, "response", {})
        code = ((response.get("Error") or {}).get("Code"))
        if code == "ConditionalCheckFailedException":
            raise ReplayDetected("MPI assertion replay rejected") from exc
        raise


def _read_bundle(response):
    chunks = []
    total_bytes = 0
    while True:
        chunk = response.read(min(65536, MAX_FHIR_RESPONSE_BYTES + 1 - total_bytes))
        if not chunk:
            break
        total_bytes += len(chunk)
        if total_bytes > MAX_FHIR_RESPONSE_BYTES:
            raise ValueError("MPI Bundle response too large")
        chunks.append(chunk)
    raw = b"".join(chunks)
    body = json.loads(raw.decode("utf-8"))
    if not isinstance(body, dict) or body.get("resourceType") != "Bundle" or not isinstance(body.get("entry"), list):
        raise ValueError("Invalid MPI Bundle")
    if len(body["entry"]) > MAX_MPI_ENTRIES:
        raise ValueError("MPI Bundle contains too many entries")
    links = body.get("link", [])
    if not isinstance(links, list) or any(
        isinstance(link, dict) and link.get("relation") == "next" for link in links
    ):
        raise ValueError("Paginated MPI Bundle is not accepted")
    ihs = set()
    for entry in body["entry"]:
        patient = entry.get("resource") if isinstance(entry, dict) else None
        if not isinstance(patient, dict) or patient.get("resourceType") != "Patient":
            raise ValueError("MPI Bundle contains a non-Patient entry")
        identifiers = patient.get("identifier", [])
        if not isinstance(identifiers, list):
            raise ValueError("MPI Patient identifiers are malformed")
        for identifier in identifiers:
            if isinstance(identifier, dict) and identifier.get("system") == "https://fhir.kemkes.go.id/id/ihs-number" and identifier.get("use") == "official":
                value = identifier.get("value")
                if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9]{1,64}", value.strip()):
                    raise ValueError("MPI official IHS identifier is malformed")
                ihs.add(value.strip())
                if len(ihs) > MAX_IHS_VALUES:
                    raise ValueError("MPI Bundle contains too many distinct IHS identifiers")
    total = body.get("total")
    if total is not None:
        if (not isinstance(total, int) or isinstance(total, bool)
            or total != len(body["entry"])):
            raise ValueError("Incomplete or inconsistent MPI Bundle total")
        count = total
    else:
        count = len(body["entry"])
    return count, sorted(ihs)


def lambda_handler(event, context):
    auth = (((event.get("requestContext") or {}).get("authorizer") or {}).get("lambda") or {})
    tenant_id, user_id, role = auth.get("tenant_id"), auth.get("user_id"), auth.get("role")
    if not tenant_id or not user_id or role not in MPI_ROLES:
        return _response(403, {"success": False, "error": "Authorized tenant context is required"})
    headers = {str(k).lower(): str(v) for k, v in (event.get("headers") or {}).items()}
    local_org = headers.get("x-satucore-local-organization-id", "").strip()
    sat_org = headers.get("x-satucore-organization-id", "").strip()
    assertion = headers.get("x-satucore-bridge-assertion", "").strip()
    if not local_org or not sat_org or not assertion:
        return _response(403, {"success": False, "error": "Signed MPI authorization is required"})
    stage = "request_validation"
    try:
        payload = _json_body(event)
        if set(payload) != {"operation", "patient_id", "nik"} or payload.get("operation") != "mpi_lookup":
            return _response(400, {"success": False, "error": "Only the MPI lookup operation is accepted"})
        patient_id, nik = payload.get("patient_id"), payload.get("nik")
        if not isinstance(patient_id, str) or not patient_id or not isinstance(nik, str) or not re.fullmatch(r"[0-9]{16}", nik):
            return _response(400, {"success": False, "error": "Valid MPI lookup identifiers are required"})
        stage = "assertion_verification"
        claims = _verify_assertion(assertion, _read_assertion_secret())
        if (claims["tenant_id"] != tenant_id or claims["sub"] != user_id or claims["role"] != role
            or claims["organization_id"] != local_org or claims["satusehat_organization_id"] != sat_org
            or claims["patient_id"] != patient_id
            or not hmac.compare_digest(claims["nik_hash"], hashlib.sha256(nik.encode("ascii")).hexdigest())):
            return _response(403, {"success": False, "error": "MPI authorization does not match the authenticated facility and Patient context"})
        stage = "credential_lookup"
        client_id, client_secret = _read_secret(local_org)
        fingerprint = hashlib.sha256((client_id + ":" + client_secret).encode("utf-8")).hexdigest()
        if not hmac.compare_digest(fingerprint, claims["credential_fingerprint"]):
            return _response(403, {"success": False, "error": "Sandbox credentials do not match the selected facility connection"})
        stage = "replay_protection"
        _consume_assertion_once(claims["jti"], claims["exp"])
        stage = "oauth"
        token_data = urllib.parse.urlencode({"client_id": client_id, "client_secret": client_secret}).encode("utf-8")
        token_status, token = _post(
            TOKEN_URL, token_data,
            {"content-type": "application/x-www-form-urlencoded", "accept": "application/json"}, 10
        )
        if not 200 <= token_status < 300 or not isinstance(token, dict) or not token.get("access_token"):
            return _response(502, {"success": False, "stage": "oauth", "upstream_status": token_status, "error": "SATUSEHAT Sandbox OAuth2 failed"})
        stage = "mpi_search"
        query = urllib.parse.urlencode({"identifier": "https://fhir.kemkes.go.id/id/nik|" + nik})
        request = urllib.request.Request(
            FHIR_PATIENT_URL + "?" + query,
            headers={"authorization": "Bearer " + str(token["access_token"]), "accept": "application/fhir+json"},
            method="GET",
        )
        try:
            with urllib.request.urlopen(request, timeout=18) as response:
                status = response.status
                count, ihs_numbers = _read_bundle(response)
        except urllib.error.HTTPError as exc:
            # Never log or return provider response bodies; they may contain PHI.
            return _response(502, {"success": False, "stage": "mpi_search", "upstream_status": exc.code, "error": "SATUSEHAT MPI request failed"})
        if status < 200 or status >= 300:
            return _response(502, {"success": False, "stage": "mpi_search", "upstream_status": status, "error": "SATUSEHAT MPI request failed"})
        return _response(200, {
            "success": True, "stage": "mpi_lookup", "tenant_id": tenant_id,
            "organization_id": local_org, "satusehat_organization_id": sat_org,
            "match_count": count, "ihs_numbers": ihs_numbers
        })
    except ReplayDetected:
        return _response(409, {"success": False, "error": "MPI assertion has already been used"})
    except (ValueError, KeyError, json.JSONDecodeError):
        LOGGER.warning("mpi_bridge_rejected stage=%s", stage)
        return _response(400, {"success": False, "stage": stage, "error": "Invalid MPI request or bridge configuration"})
    except Exception as exc:
        LOGGER.warning("mpi_bridge_failed stage=%s error_type=%s", stage, type(exc).__name__)
        return _response(503, {"success": False, "stage": stage, "error": "SATUSEHAT MPI bridge could not complete the request"})
