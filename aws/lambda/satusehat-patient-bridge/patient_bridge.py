import base64
import hashlib
import hmac
import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request

import boto3


secrets = boto3.client("secretsmanager")
TOKEN_URL = "https://api-satusehat-stg.dto.kemkes.go.id/oauth2/v1/accesstoken?grant_type=client_credentials"
FHIR_PATIENT_URL = "https://api-satusehat-stg.dto.kemkes.go.id/fhir-r4/v1/Patient"
ALLOWED_ROLES = {"tenant_admin", "clinic_admin", "data_manager", "submitter"}
MAX_BODY_BYTES = 256_000
MAX_ASSERTION_TTL_SECONDS = 120


def _response(status, payload):
    return {
        "statusCode": status,
        "headers": {
            "content-type": "application/json",
            "cache-control": "no-store",
        },
        "body": json.dumps(payload, separators=(",", ":")),
    }


def _json_body(event):
    body = event.get("body")
    if not isinstance(body, str) or not body:
        raise ValueError("JSON request body is required")
    if event.get("isBase64Encoded") is True:
        body = base64.b64decode(body, validate=True).decode("utf-8")
    if len(body.encode("utf-8")) > MAX_BODY_BYTES:
        raise ValueError("Request body is too large")
    parsed = json.loads(body)
    if not isinstance(parsed, dict):
        raise ValueError("Request body must be a JSON object")
    return parsed


def _canonical_json(value):
    # Patient payloads contain strings, booleans, integers, arrays and objects.
    # Reject floating-point values so Deno and Python hash the same JSON bytes.
    if isinstance(value, float):
        raise ValueError("Floating-point values are not accepted in the approved Patient payload")
    if isinstance(value, list):
        return "[" + ",".join(_canonical_json(item) for item in value) + "]"
    if isinstance(value, dict):
        items = sorted(value.items(), key=lambda item: item[0])
        return "{" + ",".join(
            json.dumps(key, ensure_ascii=False) + ":" + _canonical_json(item)
            for key, item in items
        ) + "}"
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def _payload_hash(patient):
    return hashlib.sha256(_canonical_json(patient).encode("utf-8")).hexdigest()


def _b64url_decode(value):
    if not isinstance(value, str) or not value:
        raise ValueError("Invalid bridge assertion")
    padding = "=" * (-len(value) % 4)
    return base64.urlsafe_b64decode(value + padding)


def _read_assertion_secret():
    secret_arn = os.environ.get("BRIDGE_ASSERTION_SECRET_ARN", "").strip()
    if not secret_arn:
        raise ValueError("Bridge assertion secret is not configured")
    value = secrets.get_secret_value(SecretId=secret_arn).get("SecretString")
    if not isinstance(value, str) or len(value.encode("utf-8")) < 32:
        raise ValueError("Bridge assertion secret is unavailable or too short")
    return value


def _verify_assertion(token, secret):
    parts = token.split(".") if isinstance(token, str) else []
    if len(parts) != 3:
        raise ValueError("Invalid bridge assertion")

    header = json.loads(_b64url_decode(parts[0]).decode("utf-8"))
    claims = json.loads(_b64url_decode(parts[1]).decode("utf-8"))
    if not isinstance(header, dict) or header.get("alg") != "HS256" or header.get("typ") != "JWT":
        raise ValueError("Unsupported bridge assertion algorithm")

    signed = (parts[0] + "." + parts[1]).encode("ascii")
    expected = hmac.new(secret.encode("utf-8"), signed, hashlib.sha256).digest()
    supplied = _b64url_decode(parts[2])
    if not hmac.compare_digest(expected, supplied):
        raise ValueError("Invalid bridge assertion signature")

    now = int(time.time())
    issued_at = claims.get("iat")
    expires_at = claims.get("exp")
    if (
        not isinstance(issued_at, int) or isinstance(issued_at, bool)
        or not isinstance(expires_at, int) or isinstance(expires_at, bool)
        or issued_at > now + 30
        or expires_at <= now
        or expires_at <= issued_at
        or expires_at - issued_at > MAX_ASSERTION_TTL_SECONDS
    ):
        raise ValueError("Bridge assertion is expired or outside its validity window")

    required = (
        "iss", "aud", "sub", "tenant_id", "organization_id",
        "satusehat_organization_id", "fhir_resource_id", "approval_id",
        "payload_hash", "credential_fingerprint", "idempotency_key", "role",
    )
    if any(not isinstance(claims.get(key), str) or not claims[key] for key in required):
        raise ValueError("Bridge assertion is missing required claims")
    if claims["iss"] != "satucore-patient-submit" or claims["aud"] != "satucore-patient-bridge":
        raise ValueError("Bridge assertion issuer or audience is invalid")
    if claims["role"] not in ALLOWED_ROLES:
        raise ValueError("Bridge assertion role is not permitted")
    if len(claims["payload_hash"]) != 64 or any(c not in "0123456789abcdef" for c in claims["payload_hash"]):
        raise ValueError("Bridge assertion payload hash is invalid")
    if len(claims["credential_fingerprint"]) != 64 or any(c not in "0123456789abcdef" for c in claims["credential_fingerprint"]):
        raise ValueError("Bridge assertion credential fingerprint is invalid")
    if len(claims["idempotency_key"]) < 16 or len(claims["idempotency_key"]) > 200:
        raise ValueError("Bridge assertion idempotency key is invalid")
    return claims


def _read_secret(organization_id):
    mapping = json.loads(os.environ["ORGANIZATION_SECRET_MAP"])
    if not isinstance(mapping, dict):
        raise ValueError("Tenant Sandbox credential mapping is invalid")
    secret_id = mapping.get(organization_id)
    if not isinstance(secret_id, str) or not secret_id:
        raise ValueError("Tenant Sandbox credential mapping is not configured")
    value = secrets.get_secret_value(SecretId=secret_id).get("SecretString")
    if not value:
        raise ValueError("Tenant Sandbox credential secret is unavailable")
    parsed = json.loads(value)
    client_id = parsed.get(os.getenv("SATUSEHAT_CLIENT_ID_KEY", "SATUSEHAT_CLIENT_ID")) or parsed.get("client_id")
    client_secret = parsed.get(os.getenv("SATUSEHAT_CLIENT_SECRET_KEY", "SATUSEHAT_CLIENT_SECRET")) or parsed.get("client_secret")
    if not client_id or not client_secret:
        raise ValueError("Tenant Sandbox credentials are incomplete")
    return client_id, client_secret


def _post(url, data, headers, timeout):
    request = urllib.request.Request(url, data=data, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read(2_000_000)
            return response.status, json.loads(raw.decode("utf-8"))
    except urllib.error.HTTPError as exc:
        raw = exc.read(2_000_000)
        try:
            parsed = json.loads(raw.decode("utf-8"))
        except Exception:
            parsed = {}
        return exc.code, parsed


def lambda_handler(event, context):
    auth_context = (((event.get("requestContext") or {}).get("authorizer") or {}).get("lambda") or {})
    tenant_id = auth_context.get("tenant_id")
    user_id = auth_context.get("user_id")
    role = auth_context.get("role")
    if not tenant_id or not user_id or role not in ALLOWED_ROLES:
        return _response(403, {"success": False, "error": "Authorized tenant context is required"})

    headers = {str(k).lower(): str(v) for k, v in (event.get("headers") or {}).items()}
    organization_header = headers.get("x-satucore-organization-id", "").strip()
    assertion_token = headers.get("x-satucore-bridge-assertion", "").strip()
    if not organization_header or not assertion_token:
        return _response(403, {"success": False, "error": "Signed submission authorization is required"})

    try:
        payload = _json_body(event)
        if set(payload.keys()) != {"patient"}:
            return _response(400, {"success": False, "error": "Only the approved Patient resource is accepted"})
        patient = payload.get("patient")
        if not isinstance(patient, dict) or patient.get("resourceType") != "Patient":
            return _response(400, {"success": False, "error": "FHIR Patient resource required"})

        assertion_secret = _read_assertion_secret()
        claims = _verify_assertion(assertion_token, assertion_secret)
        if (
            claims["tenant_id"] != tenant_id
            or claims["sub"] != user_id
            or claims["role"] != role
            or claims["satusehat_organization_id"] != organization_header
        ):
            return _response(403, {"success": False, "error": "Submission authorization does not match the authenticated tenant context"})

        if _payload_hash(patient) != claims["payload_hash"]:
            return _response(409, {"success": False, "error": "Patient payload does not match the approved payload hash"})

        # Local organization/resource/approval identifiers are signed claims.
        # The Supabase Edge Function is the transaction authority and signs only
        # after it has rechecked the exact approved resource and facility scope.
        client_id, client_secret = _read_secret(claims["organization_id"])
        actual_credential_fingerprint = hashlib.sha256(
            (client_id + ":" + client_secret).encode("utf-8")
        ).hexdigest()
        if not hmac.compare_digest(actual_credential_fingerprint, claims["credential_fingerprint"]):
            return _response(403, {
                "success": False,
                "error": "Selected Sandbox credentials do not match the verified facility connection",
            })
        token_data = urllib.parse.urlencode({
            "client_id": client_id,
            "client_secret": client_secret,
        }).encode("utf-8")

        try:
            token_status, token_body = _post(
                TOKEN_URL,
                token_data,
                {
                    "content-type": "application/x-www-form-urlencoded",
                    "accept": "application/json",
                },
                timeout=10,
            )
        except Exception:
            return _response(502, {
                "success": False,
                "stage": "oauth",
                "outcome_unknown": False,
                "error": "SATUSEHAT Sandbox OAuth2 network request failed; no Patient request was sent",
            })

        if token_status < 200 or token_status >= 300 or not token_body.get("access_token"):
            return _response(502, {
                "success": False,
                "stage": "oauth",
                "outcome_unknown": False,
                "upstream_status": token_status,
                "error": "SATUSEHAT Sandbox OAuth2 failed",
            })

        try:
            fhir_status, fhir_body = _post(
                FHIR_PATIENT_URL,
                json.dumps(patient, separators=(",", ":"), ensure_ascii=False).encode("utf-8"),
                {
                    "authorization": "Bearer " + str(token_body["access_token"]),
                    "content-type": "application/json",
                    "accept": "application/json",
                },
                timeout=18,
            )
        except Exception:
            return _response(502, {
                "success": False,
                "stage": "outcome_unknown",
                "outcome_unknown": True,
                "error": "Patient request outcome is unknown; reconcile with SATUSEHAT before retrying",
            })

        minimized = {
            "resourceType": fhir_body.get("resourceType") if isinstance(fhir_body, dict) else None,
            "id": fhir_body.get("id") if isinstance(fhir_body, dict) else None,
            "issue": [
                {"severity": item.get("severity"), "code": item.get("code")}
                for item in (fhir_body.get("issue", []) if isinstance(fhir_body, dict) else [])[:10]
                if isinstance(item, dict)
            ],
        }
        ok = (
            200 <= fhir_status < 300
            and minimized["resourceType"] == "Patient"
            and isinstance(minimized["id"], str)
            and bool(minimized["id"])
        )
        if 200 <= fhir_status < 300 and not ok:
            return _response(502, {
                "success": False,
                "stage": "outcome_unknown",
                "outcome_unknown": True,
                "http_status": fhir_status,
                "error": "SATUSEHAT returned success without a verifiable Patient resource ID; reconcile before retrying",
            })
        if fhir_status >= 500:
            return _response(502, {
                "success": False,
                "stage": "outcome_unknown",
                "outcome_unknown": True,
                "http_status": fhir_status,
                "error": "SATUSEHAT returned a server error; Patient creation outcome is unknown and must be reconciled before retrying",
            })
        return _response(200 if ok else 502, {
            "success": ok,
            "stage": "submitted" if ok else "satusehat_response",
            "http_status": fhir_status,
            "response": minimized,
            "ihs_number": minimized["id"] if ok else None,
        })

    except (ValueError, KeyError, json.JSONDecodeError):
        return _response(400, {"success": False, "error": "Invalid request or Sandbox bridge configuration"})
    except Exception:
        return _response(503, {
            "success": False,
            "stage": "configuration",
            "outcome_unknown": False,
            "error": "Sandbox bridge configuration or credential retrieval failed; no Patient request was sent",
        })
