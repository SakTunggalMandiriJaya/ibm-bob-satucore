import hashlib
import hmac
import json
import os
import time
import urllib.parse

import patient_bridge


FHIR_BASE = "https://api-satusehat-stg.dto.kemkes.go.id/fhir-r4/v1"
MAX_PREFLIGHT_ASSERTION_TTL = 120


def _verify_preflight_assertion(token, secret):
    parts = token.split(".") if isinstance(token, str) else []
    if len(parts) != 3:
        raise ValueError("Invalid preflight assertion")
    header = json.loads(patient_bridge._b64url_decode(parts[0]).decode("utf-8"))
    claims = json.loads(patient_bridge._b64url_decode(parts[1]).decode("utf-8"))
    if not isinstance(header, dict) or header.get("alg") != "HS256" or header.get("typ") != "JWT":
        raise ValueError("Unsupported preflight assertion")
    signed = (parts[0] + "." + parts[1]).encode("ascii")
    expected = hmac.new(secret.encode("utf-8"), signed, hashlib.sha256).digest()
    if not hmac.compare_digest(expected, patient_bridge._b64url_decode(parts[2])):
        raise ValueError("Invalid preflight assertion signature")
    now = int(time.time())
    issued, expires = claims.get("iat"), claims.get("exp")
    if (not isinstance(issued, int) or isinstance(issued, bool)
        or not isinstance(expires, int) or isinstance(expires, bool)
        or issued > now + 30 or expires <= now or expires <= issued
        or expires - issued > MAX_PREFLIGHT_ASSERTION_TTL):
        raise ValueError("Preflight assertion expired")
    required = ("iss", "aud", "purpose", "sub", "tenant_id", "organization_id",
                "satusehat_organization_id", "credential_fingerprint", "role")
    if any(not isinstance(claims.get(k), str) or not claims[k] for k in required):
        raise ValueError("Preflight assertion claims are incomplete")
    if claims["iss"] != "satucore-facility-preflight" or claims["aud"] != "satucore-facility-preflight-bridge" or claims["purpose"] != "facility_preflight":
        raise ValueError("Preflight assertion purpose is invalid")
    if len(claims["credential_fingerprint"]) != 64:
        raise ValueError("Preflight credential fingerprint is invalid")
    return claims


def lambda_handler(event, context):
    auth = (((event.get("requestContext") or {}).get("authorizer") or {}).get("lambda") or {})
    tenant_id, user_id, role = auth.get("tenant_id"), auth.get("user_id"), auth.get("role")
    if not tenant_id or not user_id or role not in patient_bridge.ALLOWED_ROLES:
        return patient_bridge._response(403, {"success": False, "error": "Authorized tenant context is required"})
    headers = {str(k).lower(): str(v) for k, v in (event.get("headers") or {}).items()}
    local_org_id = headers.get("x-satucore-local-organization-id", "").strip()
    satusehat_org_id = headers.get("x-satucore-organization-id", "").strip()
    assertion = headers.get("x-satucore-bridge-assertion", "").strip()
    if not local_org_id or not satusehat_org_id or not assertion:
        return patient_bridge._response(403, {"success": False, "error": "Signed facility preflight authorization is required"})
    try:
        secret = patient_bridge._read_assertion_secret()
        claims = _verify_preflight_assertion(assertion, secret)
        if (claims["tenant_id"] != tenant_id or claims["sub"] != user_id or claims["role"] != role
            or claims["organization_id"] != local_org_id
            or claims["satusehat_organization_id"] != satusehat_org_id):
            return patient_bridge._response(403, {"success": False, "error": "Preflight authorization does not match the authenticated facility context"})
        client_id, client_secret = patient_bridge._read_secret(local_org_id)
        fingerprint = hashlib.sha256((client_id + ":" + client_secret).encode("utf-8")).hexdigest()
        if not hmac.compare_digest(fingerprint, claims["credential_fingerprint"]):
            return patient_bridge._response(403, {"success": False, "error": "Sandbox credentials do not match the selected facility connection"})
        token_body = urllib.parse.urlencode({"client_id": client_id, "client_secret": client_secret}).encode("utf-8")
        token_status, token = patient_bridge._post(
            patient_bridge.TOKEN_URL, token_body,
            {"content-type": "application/x-www-form-urlencoded", "accept": "application/json"}, 10
        )
        if not 200 <= token_status < 300 or not isinstance(token, dict) or not token.get("access_token"):
            return patient_bridge._response(502, {"success": False, "stage": "oauth", "oauth_http_status": token_status, "error": "Sandbox OAuth preflight failed; no Patient request was sent"})
        import urllib.request
        request = urllib.request.Request(
            FHIR_BASE + "/metadata",
            headers={"authorization": "Bearer " + str(token["access_token"]), "accept": "application/fhir+json"},
            method="GET",
        )
        try:
            import urllib.error
            with urllib.request.urlopen(request, timeout=12) as response:
                metadata_status = response.status
                metadata = json.loads(response.read(1_000_000).decode("utf-8"))
        except urllib.error.HTTPError as error:
            return patient_bridge._response(502, {"success": False, "stage": "fhir_metadata", "oauth_http_status": token_status, "fhir_http_status": error.code, "error": "Sandbox FHIR metadata check failed"})
        if metadata_status < 200 or metadata_status >= 300 or not isinstance(metadata, dict) or metadata.get("resourceType") != "CapabilityStatement" or metadata.get("fhirVersion") != "4.0.1":
            return patient_bridge._response(502, {"success": False, "stage": "fhir_metadata", "oauth_http_status": token_status, "fhir_http_status": metadata_status, "error": "Sandbox FHIR R4 CapabilityStatement verification failed"})
        # Verify the supplied SATUSEHAT Organization ID against the FHIR server.
        org_request = urllib.request.Request(
            FHIR_BASE + "/Organization/" + urllib.parse.quote(satusehat_org_id, safe=""),
            headers={"authorization": "Bearer " + str(token["access_token"]), "accept": "application/fhir+json"},
            method="GET",
        )
        try:
            with urllib.request.urlopen(org_request, timeout=12) as response:
                org_status = response.status
                org_resource = json.loads(response.read(500_000).decode("utf-8"))
        except urllib.error.HTTPError as error:
            return patient_bridge._response(502, {"success": False, "stage": "organization", "oauth_http_status": token_status, "fhir_http_status": error.code, "error": "SATUSEHAT Organization verification failed"})
        if org_status < 200 or org_status >= 300 or not isinstance(org_resource, dict) or org_resource.get("resourceType") != "Organization" or org_resource.get("id") != satusehat_org_id:
            return patient_bridge._response(409, {"success": False, "stage": "organization", "fhir_http_status": org_status, "error": "SATUSEHAT Organization ID could not be verified against the selected credentials"})
        return patient_bridge._response(200, {
            "success": True, "stage": "facility_preflight",
            "environment": "sandbox", "tenant_id": tenant_id,
            "organization_id": local_org_id, "satusehat_organization_id": satusehat_org_id,
            "credential_fingerprint": fingerprint, "oauth_http_status": token_status,
            "fhir_metadata_http_status": metadata_status, "fhir_version": metadata.get("fhirVersion"),
            "organization_http_status": org_status, "organization_verified": True,
            "patient_submission_enabled": False
        })
    except (ValueError, KeyError, json.JSONDecodeError):
        return patient_bridge._response(400, {"success": False, "error": "Invalid preflight request or bridge configuration"})
    except Exception:
        return patient_bridge._response(503, {"success": False, "stage": "preflight_transport", "error": "Sandbox facility preflight could not be completed"})
