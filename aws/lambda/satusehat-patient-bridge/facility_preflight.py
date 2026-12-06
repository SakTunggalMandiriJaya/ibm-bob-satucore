import hashlib
import hmac
import json
import logging
import math
import os
import time
import urllib.error
import urllib.parse
import urllib.request

import patient_bridge


FHIR_BASE = "https://api-satusehat-stg.dto.kemkes.go.id/fhir-r4/v1"
MAX_PREFLIGHT_ASSERTION_TTL = 120
LOGGER = logging.getLogger(__name__)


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


def _body_format(raw):
    if not raw: return 'empty'
    stripped = raw.lstrip()
    if stripped.startswith((b'<!DOCTYPE html', b'<html', b'<HTML')): return 'html'
    if stripped.startswith((b'<?xml', b'<')): return 'xml_or_markup'
    if stripped.startswith((b'{', b'[')): return 'json_like'
    return 'non_json'

def _read_fhir_json(response, stage, max_bytes):
    content_type = response.headers.get('Content-Type', '').split(';')[0].strip().lower()
    raw = response.read(max_bytes)
    try:
        parsed = json.loads(raw.decode('utf-8'))
    except (UnicodeDecodeError, json.JSONDecodeError):
        LOGGER.warning('facility_preflight_non_json stage=%s http_status=%s content_type=%s body_bytes=%s body_format=%s', stage, response.status, content_type or 'missing', len(raw), _body_format(raw))
        raise ValueError('FHIR response was not valid JSON')
    return parsed, content_type, len(raw)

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
    stage = "assertion_secret"
    try:
        secret = patient_bridge._read_assertion_secret()
        stage = "assertion_verification"
        claims = _verify_preflight_assertion(assertion, secret)
        stage = "facility_context"
        if (claims["tenant_id"] != tenant_id or claims["sub"] != user_id or claims["role"] != role
            or claims["organization_id"] != local_org_id
            or claims["satusehat_organization_id"] != satusehat_org_id):
            return patient_bridge._response(403, {"success": False, "error": "Preflight authorization does not match the authenticated facility context"})
        stage = "credential_lookup"
        client_id, client_secret = patient_bridge._read_secret(local_org_id)
        stage = "credential_fingerprint"
        fingerprint = hashlib.sha256((client_id + ":" + client_secret).encode("utf-8")).hexdigest()
        if not hmac.compare_digest(fingerprint, claims["credential_fingerprint"]):
            return patient_bridge._response(403, {"success": False, "error": "Sandbox credentials do not match the selected facility connection"})
        token_body = urllib.parse.urlencode({"client_id": client_id, "client_secret": client_secret}).encode("utf-8")
        stage = "oauth_request"
        token_status, token = patient_bridge._post(
            patient_bridge.TOKEN_URL, token_body,
            {"content-type": "application/x-www-form-urlencoded", "accept": "application/json"}, 10
        )
        stage = "oauth_response"
        if not 200 <= token_status < 300 or not isinstance(token, dict) or not token.get("access_token"):
            return patient_bridge._response(502, {"success": False, "stage": "oauth", "oauth_http_status": token_status, "error": "Sandbox OAuth preflight failed; no Patient request was sent"})
        token_type = str(token.get("token_type", "")).strip().lower()
        expires_in = token.get("expires_in")
        try:
            expires_seconds = float(expires_in) if not isinstance(expires_in, bool) else 0
        except (TypeError, ValueError):
            expires_seconds = 0
        expires_in_valid = math.isfinite(expires_seconds) and expires_seconds > 0
        if token_type not in ("bearertoken", "bearer") or not expires_in_valid:
            LOGGER.warning("facility_preflight_oauth_contract_invalid token_type_present=%s expires_in_valid=%s", bool(token_type), expires_in_valid)
            return patient_bridge._response(502, {"success": False, "stage": "oauth_response", "oauth_http_status": token_status, "error": "Sandbox OAuth response did not contain a valid Bearer token contract"})
        stage = "fhir_metadata_request"
        request = urllib.request.Request(
            FHIR_BASE + "/metadata",
            headers={"authorization": "Bearer " + str(token["access_token"]), "accept": "application/fhir+json"},
            method="GET",
        )
        try:
            with urllib.request.urlopen(request, timeout=12) as response:
                metadata_status = response.status
                metadata, metadata_content_type, metadata_bytes = _read_fhir_json(response, "fhir_metadata", 1_000_000)
        except urllib.error.HTTPError as error:
            content_type = error.headers.get("Content-Type", "").split(";")[0].strip().lower()
            raw = error.read(1_000_000)
            LOGGER.warning("facility_preflight_fhir_http_error stage=fhir_metadata http_status=%s content_type=%s body_bytes=%s body_format=%s", error.code, content_type or "missing", len(raw), _body_format(raw))
            return patient_bridge._response(502, {"success": False, "stage": "fhir_metadata", "oauth_http_status": token_status, "fhir_http_status": error.code, "fhir_content_type": content_type or None, "fhir_body_bytes": len(raw), "error": "Sandbox FHIR metadata check failed"})
        except ValueError:
            return patient_bridge._response(502, {"success": False, "stage": "fhir_metadata", "oauth_http_status": token_status, "fhir_http_status": metadata_status, "fhir_content_type": metadata_content_type or None, "fhir_body_bytes": metadata_bytes, "error": "Sandbox FHIR metadata response was not valid JSON"})
        stage = "fhir_metadata_validation"
        if metadata_status < 200 or metadata_status >= 300 or not isinstance(metadata, dict) or metadata.get("resourceType") != "CapabilityStatement" or metadata.get("fhirVersion") != "4.0.1":
            return patient_bridge._response(502, {"success": False, "stage": "fhir_metadata", "oauth_http_status": token_status, "fhir_http_status": metadata_status, "error": "Sandbox FHIR R4 CapabilityStatement verification failed"})
        # Verify the supplied SATUSEHAT Organization ID against the FHIR server.
        stage = "organization_request"
        org_request = urllib.request.Request(
            FHIR_BASE + "/Organization/" + urllib.parse.quote(satusehat_org_id, safe=""),
            headers={"authorization": "Bearer " + str(token["access_token"]), "accept": "application/fhir+json"},
            method="GET",
        )
        try:
            with urllib.request.urlopen(org_request, timeout=12) as response:
                org_status = response.status
                org_resource, org_content_type, org_bytes = _read_fhir_json(response, "organization", 500_000)
        except urllib.error.HTTPError as error:
            content_type = error.headers.get("Content-Type", "").split(";")[0].strip().lower()
            raw = error.read(500_000)
            LOGGER.warning("facility_preflight_fhir_http_error stage=organization http_status=%s content_type=%s body_bytes=%s body_format=%s", error.code, content_type or "missing", len(raw), _body_format(raw))
            return patient_bridge._response(502, {"success": False, "stage": "organization", "oauth_http_status": token_status, "fhir_http_status": error.code, "fhir_content_type": content_type or None, "fhir_body_bytes": len(raw), "error": "SATUSEHAT Organization verification failed"})
        except ValueError:
            return patient_bridge._response(502, {"success": False, "stage": "organization", "oauth_http_status": token_status, "fhir_http_status": org_status, "fhir_content_type": org_content_type or None, "fhir_body_bytes": org_bytes, "error": "SATUSEHAT Organization response was not valid JSON"})
        stage = "organization_validation"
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
    except (ValueError, KeyError, json.JSONDecodeError) as exc:
        LOGGER.warning("facility_preflight_rejected stage=%s error_type=%s", stage, type(exc).__name__)
        return patient_bridge._response(400, {"success": False, "stage": stage, "diagnostic_code": "preflight_input_or_configuration_invalid", "error": "Invalid preflight request or bridge configuration"})
    except Exception as exc:
        LOGGER.exception("facility_preflight_unexpected stage=%s error_type=%s", stage, type(exc).__name__)
        return patient_bridge._response(503, {"success": False, "stage": stage, "diagnostic_code": "preflight_unexpected_failure", "error": "Sandbox facility preflight could not be completed"})
