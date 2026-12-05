import base64
import json
import os
import urllib.error
import urllib.parse
import urllib.request

import boto3


secrets = boto3.client("secretsmanager")
TOKEN_URL = "https://api-satusehat-stg.dto.kemkes.go.id/oauth2/v1/accesstoken?grant_type=client_credentials"
FHIR_PATIENT_URL = "https://api-satusehat-stg.dto.kemkes.go.id/fhir-r4/v1/Patient"


def _json_body(event):
    body = event.get("body") or "{}"
    if event.get("isBase64Encoded"):
        body = base64.b64decode(body).decode("utf-8")
    return json.loads(body)


def _response(status, payload):
    return {
        "statusCode": status,
        "headers": {"content-type": "application/json", "cache-control": "no-store"},
        "body": json.dumps(payload, separators=(",", ":")),
    }


def _read_secret(tenant_id):
    mapping = json.loads(os.environ["TENANT_SECRET_MAP"])
    secret_id = mapping.get(tenant_id)
    if not secret_id:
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
    if not tenant_id or not user_id or role not in {"tenant_admin", "clinic_admin", "data_manager", "submitter"}:
        return _response(403, {"success": False, "error": "Authorized tenant context is required"})

    try:
        payload = _json_body(event)
        patient = payload.get("patient")
        organization_id = (event.get("headers") or {}).get("x-satucore-organization-id")
        if not isinstance(patient, dict) or patient.get("resourceType") != "Patient":
            return _response(400, {"success": False, "error": "FHIR Patient resource required"})
        if payload.get("tenant_id") or payload.get("client_id") or payload.get("client_secret"):
            return _response(400, {"success": False, "error": "Tenant and credential overrides are not accepted in the request body"})
        if patient.get("managingOrganization", {}).get("identifier", {}).get("value") and organization_id:
            if patient["managingOrganization"]["identifier"]["value"] != organization_id:
                return _response(409, {"success": False, "error": "Patient managingOrganization does not match authorized facility"})
        client_id, client_secret = _read_secret(tenant_id)
        token_data = urllib.parse.urlencode({"client_id": client_id, "client_secret": client_secret}).encode()
        token_status, token_body = _post(
            TOKEN_URL, token_data,
            {"content-type": "application/x-www-form-urlencoded", "accept": "application/json"},
            timeout=10,
        )
        if token_status < 200 or token_status >= 300 or not token_body.get("access_token"):
            return _response(502, {"success": False, "stage": "oauth", "upstream_status": token_status, "error": "SATUSEHAT Sandbox OAuth2 failed"})
        fhir_status, fhir_body = _post(
            FHIR_PATIENT_URL, json.dumps(patient, separators=(",", ":")).encode(),
            {"authorization": "Bearer " + token_body["access_token"], "content-type": "application/fhir+json", "accept": "application/fhir+json"},
            timeout=18,
        )
        minimized = {
            "resourceType": fhir_body.get("resourceType"),
            "id": fhir_body.get("id"),
            "issue": [{"severity": x.get("severity"), "code": x.get("code")} for x in fhir_body.get("issue", [])[:10] if isinstance(x, dict)],
        }
        ok = 200 <= fhir_status < 300 and fhir_body.get("resourceType") == "Patient" and isinstance(fhir_body.get("id"), str)
        return _response(200 if ok else 502, {
            "success": ok,
            "stage": "submitted" if ok else "satusehat_response",
            "http_status": fhir_status,
            "response": minimized,
            "ihs_number": fhir_body.get("id") if ok else None,
        })
    except (ValueError, KeyError, json.JSONDecodeError):
        return _response(400, {"success": False, "error": "Invalid request or tenant Sandbox configuration"})
    except Exception:
        # The caller must treat transport failures after invocation as outcome-unknown.
        return _response(502, {"success": False, "stage": "bridge", "error": "Sandbox bridge could not complete the request"})
