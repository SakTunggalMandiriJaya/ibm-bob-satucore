import base64
import hashlib
import hmac
import json
import logging
import os
import re
import time
from datetime import date
import urllib.error
import urllib.parse
import urllib.request

import boto3

try:
    from botocore.config import Config
except ImportError:
    Config = None

FHIR_PATIENT_URL = "https://api-satusehat-stg.dto.kemkes.go.id/fhir-r4/v1/Patient"
TOKEN_URL = "https://api-satusehat-stg.dto.kemkes.go.id/oauth2/v1/accesstoken?grant_type=client_credentials"
IHS_SYSTEM = "https://fhir.kemkes.go.id/id/patient-ihs-number"
NIK_SYSTEM = "https://fhir.kemkes.go.id/id/nik"
ALLOWED_ROLES = {"tenant_admin", "clinic_admin", "data_manager", "submitter"}
MAX_ASSERTION_TTL = 120
MAX_BODY_BYTES = 262144
REQUEST_BUDGET_SECONDS = 26
OAUTH_TIMEOUT_SECONDS = 5
MPI_TIMEOUT_SECONDS = 7
PATIENT_POST_TIMEOUT_SECONDS = 9
PATIENT_READBACK_TIMEOUT_SECONDS = 3
if Config is not None:
    SECRETS = boto3.client("secretsmanager", config=Config(connect_timeout=1, read_timeout=2, retries={"max_attempts": 1, "mode": "standard"}))
else:
    SECRETS = boto3.client("secretsmanager")
LOGGER = logging.getLogger(__name__)


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Reject redirects; never forward credentials or Patient data to another URL."""
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(req.full_url, code, "Redirect blocked", headers, fp)


# Use a dedicated opener rather than changing urllib's process-wide default opener.
HTTP_OPENER = urllib.request.build_opener(_NoRedirectHandler())


def _open_http(request, timeout):
    return HTTP_OPENER.open(request, timeout=timeout)


def _patient_post_http_error_result(status):
    """Treat every HTTP error after Patient POST dispatch as ambiguous.

    A status code alone does not prove that SATUSEHAT did not commit the
    Patient resource. Only a separately verified, response-specific provider
    contract may safely downgrade an outcome to a definite rejection.
    """
    if 300 <= status < 600:
        return (
            202,
            "reconciliation_required",
            "unknown",
            "SATUSEHAT did not provide a conclusive Patient-create outcome. Reconcile before retrying.",
        )
    return (
        202,
        "reconciliation_required",
        "unknown",
        "Patient create outcome is unknown. Reconcile with SATUSEHAT before retrying.",
    )


def _response(status, payload):
    return {"statusCode": status, "headers": {"content-type": "application/json", "cache-control": "no-store"}, "body": json.dumps(payload, separators=(",", ":"))}


def _b64url_encode(value):
    return base64.urlsafe_b64encode(value).decode("ascii").rstrip("=")


def _b64url_decode(value):
    if not isinstance(value, str) or not value or not re.fullmatch(r"[A-Za-z0-9_-]+", value) or len(value) % 4 == 1:
        raise ValueError("Invalid assertion")
    padded = value + "=" * (-len(value) % 4)
    decoded = base64.b64decode(padded, altchars=b"-_", validate=True)
    if _b64url_encode(decoded) != value:
        raise ValueError("Non-canonical assertion")
    return decoded


def _stable_json(value):
    if isinstance(value, list):
        return "[" + ",".join(_stable_json(item) for item in value) + "]"
    if isinstance(value, dict):
        return "{" + ",".join(json.dumps(k, ensure_ascii=False) + ":" + _stable_json(value[k]) for k in sorted(value)) + "}"
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _sha256(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def _bounded_timeout(deadline, maximum):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise TimeoutError("Patient-create request budget exhausted")
    return min(float(maximum), remaining)


def _read_assertion_secret():
    arn = os.environ.get("BRIDGE_ASSERTION_SECRET_ARN", "").strip()
    if not arn:
        raise ValueError("Assertion secret is not configured")
    value = SECRETS.get_secret_value(SecretId=arn).get("SecretString")
    if not isinstance(value, str) or len(value.encode("utf-8")) < 32:
        raise ValueError("Assertion secret unavailable")
    return value


def _read_facility_secret(organization_id):
    mapping = json.loads(os.environ["ORGANIZATION_SECRET_MAP"])
    secret_id = mapping.get(organization_id) if isinstance(mapping, dict) else None
    if not isinstance(secret_id, str) or not secret_id:
        raise ValueError("Facility credential mapping unavailable")
    raw = SECRETS.get_secret_value(SecretId=secret_id).get("SecretString")
    secret = json.loads(raw) if isinstance(raw, str) else {}
    client_id = secret.get(os.getenv("SATUSEHAT_CLIENT_ID_KEY", "SATUSEHAT_CLIENT_ID")) or secret.get("client_id")
    client_secret = secret.get(os.getenv("SATUSEHAT_CLIENT_SECRET_KEY", "SATUSEHAT_CLIENT_SECRET")) or secret.get("client_secret")
    if not isinstance(client_id, str) or not client_id or not isinstance(client_secret, str) or not client_secret:
        raise ValueError("Facility credentials incomplete")
    return client_id, client_secret


def _parse_body(event):
    raw = event.get("body")
    if not isinstance(raw, str) or not raw:
        raise ValueError("Request body required")
    if event.get("isBase64Encoded") is True:
        raw = base64.b64decode(raw, validate=True).decode("utf-8")
    if len(raw.encode("utf-8")) > MAX_BODY_BYTES:
        raise ValueError("Request body too large")
    body = json.loads(raw)
    if not isinstance(body, dict):
        raise ValueError("JSON object required")
    return body


def _verify_assertion(token, secret):
    parts = token.split(".") if isinstance(token, str) else []
    if len(parts) != 3:
        raise ValueError("Invalid assertion")
    header = json.loads(_b64url_decode(parts[0]).decode("utf-8"))
    claims = json.loads(_b64url_decode(parts[1]).decode("utf-8"))
    if not isinstance(header, dict) or header.get("alg") != "HS256" or header.get("typ") != "JWT" or not isinstance(claims, dict):
        raise ValueError("Unsupported assertion")
    signed = (parts[0] + "." + parts[1]).encode("ascii")
    expected = hmac.new(secret.encode("utf-8"), signed, hashlib.sha256).digest()
    if not hmac.compare_digest(expected, _b64url_decode(parts[2])):
        raise ValueError("Invalid assertion signature")
    now = int(time.time())
    issued, expires = claims.get("iat"), claims.get("exp")
    if (not isinstance(issued, int) or isinstance(issued, bool) or not isinstance(expires, int) or isinstance(expires, bool)
        or issued > now + 30 or expires <= now or expires <= issued or expires - issued > MAX_ASSERTION_TTL):
        raise ValueError("Assertion expired or invalid")
    required = ("iss", "aud", "purpose", "sub", "tenant_id", "role", "organization_id",
                "satusehat_organization_id", "patient_id", "fhir_resource_id", "approval_id",
                "transaction_id", "idempotency_hash", "payload_hash", "nik_hash", "credential_fingerprint")
    if any(not isinstance(claims.get(k), str) or not claims[k] for k in required):
        raise ValueError("Assertion claims incomplete")
    if claims["iss"] != "satucore-patient-create" or claims["aud"] != "satucore-patient-create-bridge" or claims["purpose"] != "patient_create":
        raise ValueError("Assertion purpose invalid")
    if claims["role"] not in ALLOWED_ROLES:
        raise ValueError("Role not permitted")
    for key in ("idempotency_hash", "payload_hash", "nik_hash", "credential_fingerprint"):
        if not re.fullmatch(r"[0-9a-f]{64}", claims[key]):
            raise ValueError("Invalid assertion digest")
    return claims


def _official_nik(patient):
    values = []
    for identifier in patient.get("identifier", []):
        if isinstance(identifier, dict) and identifier.get("system") == NIK_SYSTEM and identifier.get("use") == "official":
            value = identifier.get("value")
            if isinstance(value, str) and re.fullmatch(r"[0-9]{16}", value):
                values.append(value)
    if len(values) != 1:
        raise ValueError("Exactly one official NIK identifier is required")
    return values[0]


def _validate_patient(patient):
    if not isinstance(patient, dict) or patient.get("resourceType") != "Patient":
        raise ValueError("FHIR Patient resource required")
    names = patient.get("name")
    if not isinstance(names, list) or not any(
        isinstance(item, dict) and isinstance(item.get("text"), str) and item["text"].strip()
        for item in names
    ):
        raise ValueError("Patient.name text required")
    birth_date = patient.get("birthDate")
    if not isinstance(birth_date, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", birth_date):
        raise ValueError("Patient.birthDate required")
    try:
        date.fromisoformat(birth_date)
    except ValueError as exc:
        raise ValueError("Patient.birthDate invalid") from exc
    if patient.get("gender") not in {"male", "female"}:
        raise ValueError("Patient.gender must be male or female for the MPI NIK workflow")
    addresses = patient.get("address")
    if not isinstance(addresses, list) or not addresses:
        raise ValueError("Patient.address required")
    required_parts = {"province", "city", "district", "village", "rt", "rw"}
    has_admin_address = False
    for address in addresses:
        if not isinstance(address, dict):
            continue
        lines = address.get("line")
        if (address.get("use") != "home" or not isinstance(lines, list)
            or not any(isinstance(line, str) and line.strip() for line in lines)
            or not isinstance(address.get("city"), str) or not address["city"].strip()
            or not isinstance(address.get("postalCode"), str) or not address["postalCode"].strip()
            or address.get("country") != "ID"):
            continue
        for outer in address.get("extension", []):
            if not isinstance(outer, dict) or outer.get("url") != "https://fhir.kemkes.go.id/r4/StructureDefinition/administrativeCode":
                continue
            nested = outer.get("extension", [])
            parts = {
                item.get("url"): item.get("valueCode")
                for item in nested if isinstance(item, dict)
            }
            if required_parts.issubset(parts) and all(
                isinstance(parts[name], str) and parts[name].strip() for name in required_parts
            ):
                has_admin_address = True
                break
        if has_admin_address:
            break
    if not has_admin_address:
        raise ValueError("Patient.address requires home, line, city, postalCode, country ID and complete AdministrativeCode")
    nik = _official_nik(patient)
    return nik


def _read_provider_json(response, limit=1048576):
    raw = response.read(limit + 1)
    if len(raw) > limit:
        raise ValueError("Provider response too large")
    parsed = json.loads(raw.decode("utf-8"))
    if not isinstance(parsed, dict):
        raise ValueError("Provider response is not an object")
    return parsed

def _read_mpi_count(response):
    body = _read_provider_json(response, 2_000_000)
    if body.get("resourceType") != "Bundle" or not isinstance(body.get("entry"), list):
        raise ValueError("Invalid MPI Bundle")
    links = body.get("link", [])
    if not isinstance(links, list) or any(isinstance(item, dict) and item.get("relation") == "next" for item in links):
        raise ValueError("Paginated MPI result is not accepted")
    for entry in body["entry"]:
        patient = entry.get("resource") if isinstance(entry, dict) else None
        if not isinstance(patient, dict) or patient.get("resourceType") != "Patient":
            raise ValueError("MPI result contains a non-Patient entry")
    total = body.get("total", len(body["entry"]))
    if not isinstance(total, int) or isinstance(total, bool) or total != len(body["entry"]):
        raise ValueError("Incomplete or inconsistent MPI Bundle")
    return total


def _post(url, data, headers, timeout):
    request = urllib.request.Request(url, data=data, headers=headers, method="POST")
    try:
        with _open_http(request, timeout) as response:
            return response.status, _read_provider_json(response)
    except urllib.error.HTTPError as exc:
        # Provider error body may contain PHI. Do not parse, log or return it.
        return exc.code, None


def _extract_remote_identity(response_body, expected_nik=None):
    remote_id = response_body.get("id")
    if not isinstance(remote_id, str) or not re.fullmatch(r"[A-Za-z0-9.-]{1,64}", remote_id):
        return None, None
    identifiers = response_body.get("identifier", [])
    if not isinstance(identifiers, list):
        return remote_id, None
    if expected_nik is not None:
        nik_values = {
            item.get("value") for item in identifiers
            if isinstance(item, dict) and item.get("system") == NIK_SYSTEM
            and item.get("use") == "official" and isinstance(item.get("value"), str)
        }
        if nik_values != {expected_nik}:
            return remote_id, None
    ihs_values = {
        item.get("value") for item in identifiers
        if isinstance(item, dict) and item.get("system") == IHS_SYSTEM
        and item.get("use") == "official" and isinstance(item.get("value"), str)
        and re.fullmatch(r"[A-Za-z0-9.-]{1,64}", item["value"])
    }
    ihs = next(iter(ihs_values)) if len(ihs_values) == 1 else None
    return remote_id, ihs


def _readback_ihs(remote_id, expected_nik, access_token, deadline):
    url = FHIR_PATIENT_URL + "/" + urllib.parse.quote(remote_id, safe="")
    request = urllib.request.Request(
        url,
        headers={"authorization": "Bearer " + access_token, "accept": "application/json"},
        method="GET",
    )
    with _open_http(request, timeout=_bounded_timeout(deadline, PATIENT_READBACK_TIMEOUT_SECONDS)) as response:
        patient = _read_provider_json(response)
    if patient.get("resourceType") != "Patient" or patient.get("id") != remote_id:
        raise ValueError("SATUSEHAT Patient readback did not match the created resource")
    _, ihs = _extract_remote_identity(patient, expected_nik)
    if not ihs:
        raise ValueError("SATUSEHAT Patient readback lacks matching official NIK and IHS identifiers")
    return ihs


def lambda_handler(event, context):
    deadline = time.monotonic() + REQUEST_BUDGET_SECONDS
    auth = (((event.get("requestContext") or {}).get("authorizer") or {}).get("lambda") or {})
    tenant_id, user_id, role = auth.get("tenant_id"), auth.get("user_id"), auth.get("role")
    if not tenant_id or not user_id or role not in ALLOWED_ROLES:
        return _response(403, {"success": False, "error": "Authorized tenant context is required"})
    headers = {str(k).lower(): str(v) for k, v in (event.get("headers") or {}).items()}
    local_org = headers.get("x-satucore-local-organization-id", "").strip()
    sat_org = headers.get("x-satucore-organization-id", "").strip()
    assertion = headers.get("x-satucore-bridge-assertion", "").strip()
    if not local_org or not sat_org or not assertion:
        return _response(403, {"success": False, "error": "Signed Patient-create authorization is required"})
    stage = "request_validation"
    patient_request_started = False
    try:
        body = _parse_body(event)
        required_body = {"operation", "patient_id", "fhir_resource_id", "approval_id", "transaction_id", "idempotency_key", "payload_hash", "patient"}
        if set(body) != required_body or body.get("operation") != "patient_create":
            return _response(400, {"success": False, "error": "Invalid Patient-create request shape"})
        patient = body["patient"]
        nik = _validate_patient(patient)
        computed_payload_hash = _sha256(_stable_json(patient))
        if not hmac.compare_digest(computed_payload_hash, body["payload_hash"]):
            return _response(409, {"success": False, "error": "FHIR payload integrity check failed"})
        claims = _verify_assertion(assertion, _read_assertion_secret())
        if (claims["tenant_id"] != tenant_id or claims["sub"] != user_id or claims["role"] != role
            or claims["organization_id"] != local_org or claims["satusehat_organization_id"] != sat_org
            or claims["patient_id"] != body["patient_id"] or claims["fhir_resource_id"] != body["fhir_resource_id"]
            or claims["approval_id"] != body["approval_id"] or claims["transaction_id"] != body["transaction_id"]
            or not hmac.compare_digest(claims["idempotency_hash"], _sha256(body["idempotency_key"]))
            or not hmac.compare_digest(claims["payload_hash"], computed_payload_hash)
            or not hmac.compare_digest(claims["nik_hash"], _sha256(nik))):
            return _response(403, {"success": False, "error": "Signed authorization does not match the approved Patient payload"})
        stage = "facility_credentials"
        client_id, client_secret = _read_facility_secret(local_org)
        fingerprint = _sha256(client_id + ":" + client_secret)
        if not hmac.compare_digest(fingerprint, claims["credential_fingerprint"]):
            return _response(403, {"success": False, "error": "Sandbox credentials do not match the authorized facility"})
        stage = "oauth"
        token_data = urllib.parse.urlencode({"client_id": client_id, "client_secret": client_secret}).encode("utf-8")
        token_status, token = _post(TOKEN_URL, token_data, {"content-type": "application/x-www-form-urlencoded", "accept": "application/json"}, _bounded_timeout(deadline, OAUTH_TIMEOUT_SECONDS))
        if not 200 <= token_status < 300 or not isinstance(token, dict) or not isinstance(token.get("access_token"), str):
            return _response(502, {"success": False, "stage": "oauth", "upstream_status": token_status, "error": "SATUSEHAT Sandbox OAuth2 failed; Patient was not submitted"})
        stage = "mpi_recheck"
        mpi_query = urllib.parse.urlencode({"identifier": NIK_SYSTEM + "|" + nik})
        mpi_request = urllib.request.Request(FHIR_PATIENT_URL + "?" + mpi_query,
            headers={"authorization": "Bearer " + token["access_token"], "accept": "application/fhir+json"}, method="GET")
        try:
            with _open_http(mpi_request, timeout=_bounded_timeout(deadline, MPI_TIMEOUT_SECONDS)) as mpi_response:
                mpi_count = _read_mpi_count(mpi_response)
        except urllib.error.HTTPError as exc:
            return _response(502, {"success": False, "stage": "mpi_recheck", "upstream_status": exc.code,
                "error": "SATUSEHAT MPI recheck failed. Patient creation was not attempted."})
        except (TimeoutError, urllib.error.URLError):
            return _response(502, {"success": False, "stage": "mpi_recheck", "outcome": "not_attempted",
                "error": "SATUSEHAT MPI recheck could not complete. Patient creation was not attempted."})
        if mpi_count != 0:
            return _response(409, {"success": False, "stage": "mpi_recheck",
                "outcome": "match_found" if mpi_count == 1 else "manual_review",
                "match_count": mpi_count,
                "error": "SATUSEHAT MPI returned a Patient during the final recheck. Patient creation was blocked."})
        stage = "patient_post"
        try:
            patient_post_timeout = _bounded_timeout(deadline, PATIENT_POST_TIMEOUT_SECONDS)
        except TimeoutError:
            return _response(503, {"success": False, "stage": "patient_post", "outcome": "not_attempted",
                "error": "Time budget expired before Patient POST. Patient creation was not attempted."})
        request = urllib.request.Request(FHIR_PATIENT_URL, data=json.dumps(patient, separators=(",", ":")).encode("utf-8"),
            headers={"authorization": "Bearer " + token["access_token"], "content-type": "application/json", "accept": "application/json"}, method="POST")
        try:
            # From this point onward, transport/runtime failures are ambiguous.
            patient_request_started = True
            with _open_http(request, timeout=patient_post_timeout) as response:
                status = response.status
                try:
                    provider_body = _read_provider_json(response)
                except (ValueError, json.JSONDecodeError):
                    return _response(202, {"success": False, "stage": "reconciliation_required", "outcome": "unconfirmed",
                        "upstream_status": status, "error": "SATUSEHAT returned an unreadable success response. Reconcile before retrying."})
        except urllib.error.HTTPError as exc:
            result_status, result_stage, result_outcome, result_error = _patient_post_http_error_result(exc.code)
            return _response(result_status, {"success": False, "stage": result_stage, "upstream_status": exc.code,
                "outcome": result_outcome, "do_not_retry": result_outcome == "unknown", "error": result_error})
        except (TimeoutError, urllib.error.URLError):
            # The remote server may have committed the Patient; never instruct an automatic retry.
            return _response(202, {"success": False, "stage": "reconciliation_required", "outcome": "unknown", "error": "Patient create outcome is unknown. Reconcile with SATUSEHAT before retrying."})
        if not 200 <= status < 300:
            return _response(502, {"success": False, "stage": "patient_post", "upstream_status": status, "outcome": "rejected", "error": "SATUSEHAT rejected Patient creation"})
        if provider_body.get("resourceType") != "Patient":
            return _response(202, {"success": False, "stage": "reconciliation_required", "outcome": "unconfirmed", "upstream_status": status, "error": "SATUSEHAT returned an unrecognized success response. Reconcile before retrying."})
        remote_id, ihs = _extract_remote_identity(provider_body, nik)
        if remote_id and not ihs:
            try:
                ihs = _readback_ihs(remote_id, nik, token["access_token"], deadline)
            except (TimeoutError, urllib.error.URLError, urllib.error.HTTPError, ValueError, json.JSONDecodeError):
                return _response(202, {"success": False, "stage": "reconciliation_required", "outcome": "created_unlinked",
                    "upstream_status": status, "remote_patient_id": remote_id,
                    "error": "SATUSEHAT accepted Patient creation but MPI readback could not verify the official IHS identifier. Reconcile before retrying."})
        if not remote_id or not ihs:
            return _response(202, {"success": False, "stage": "reconciliation_required", "outcome": "created_unlinked",
                "upstream_status": status, "remote_patient_id": remote_id,
                "error": "SATUSEHAT response lacks a verifiable remote Patient ID or official IHS identifier. Do not retry."})
        # Return only minimum identifiers and HTTP status; never echo the Patient or provider body.
        return _response(200, {"success": True, "stage": "created", "outcome": "created", "upstream_status": status,
            "remote_patient_id": remote_id, "ihs_number": ihs, "ihs_identifier_system": IHS_SYSTEM})
    except (ValueError, KeyError, json.JSONDecodeError, TypeError):
        LOGGER.warning("patient_create_bridge_rejected stage=%s", stage)
        if patient_request_started:
            return _response(202, {"success": False, "stage": "reconciliation_required", "outcome": "unknown",
                "do_not_retry": True, "error": "An error occurred after Patient submission started. Reconcile with SATUSEHAT before retrying."})
        return _response(400, {"success": False, "stage": stage, "error": "Invalid Patient-create request or bridge configuration"})
    except Exception as exc:
        LOGGER.warning("patient_create_bridge_failed stage=%s error_type=%s", stage, type(exc).__name__)
        if patient_request_started:
            return _response(202, {"success": False, "stage": "reconciliation_required", "outcome": "unknown",
                "do_not_retry": True, "error": "Patient submission may have reached SATUSEHAT. Reconcile before retrying."})
        return _response(503, {"success": False, "stage": stage, "error": "Patient-create bridge could not complete the request"})
