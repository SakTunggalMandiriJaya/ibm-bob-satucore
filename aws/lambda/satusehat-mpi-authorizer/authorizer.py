import json
import logging
import os
import urllib.error
import urllib.parse
import urllib.request

ALLOWED_ROLES = {"tenant_admin", "clinic_admin", "data_manager", "clinician", "reviewer"}
LOGGER = logging.getLogger(__name__)


def _deny(reason, status=None, error_type=None):
    # Diagnostic fields are deliberately limited to non-sensitive reason/status/type.
    LOGGER.warning(
        "mpi_authorizer_denied reason=%s%s%s",
        reason,
        f" status={status}" if status is not None else "",
        f" error_type={error_type}" if error_type else "",
    )
    return {"isAuthorized": False}


def _get_json(url, headers, timeout=5):
    request = urllib.request.Request(url, headers=headers, method="GET")
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read(65536)
            return response.status, json.loads(raw.decode("utf-8"))
    except urllib.error.HTTPError as exc:
        return exc.code, None


def lambda_handler(event, context):
    # Fail closed. Never log bearer tokens, NIKs, identifiers, response bodies or clinical data.
    stage = "request"
    try:
        headers = {str(k).lower(): str(v) for k, v in (event.get("headers") or {}).items()}
        bearer = headers.get("authorization", "")
        tenant_id = headers.get("x-satucore-tenant-id", "").strip()
        if not bearer.startswith("Bearer ") or not bearer[7:].strip() or not tenant_id:
            return _deny("missing_or_invalid_auth_headers")

        stage = "configuration"
        supabase_url = os.environ["SUPABASE_URL"].rstrip("/")
        anon_key = os.environ["SUPABASE_ANON_KEY"]
        if not supabase_url or not anon_key:
            return _deny("supabase_configuration_missing")
        common = {"apikey": anon_key, "Authorization": bearer, "Accept": "application/json"}

        stage = "auth_user"
        status, user = _get_json(supabase_url + "/auth/v1/user", common)
        if status != 200:
            return _deny("supabase_auth_http_error", status=status)
        if not isinstance(user, dict) or not isinstance(user.get("id"), str) or not user["id"]:
            return _deny("supabase_auth_user_invalid")

        stage = "tenant_membership"
        query = urllib.parse.urlencode({
            "select": "tenant_id,user_id,role,status",
            "tenant_id": "eq." + tenant_id,
            "user_id": "eq." + user["id"],
            "status": "eq.active",
            "limit": "1",
        })
        status, rows = _get_json(supabase_url + "/rest/v1/tenant_members?" + query, common)
        if status != 200:
            return _deny("tenant_members_http_error", status=status)
        if not isinstance(rows, list) or len(rows) != 1:
            return _deny("tenant_membership_not_unique", status=status)
        membership = rows[0]
        if not isinstance(membership, dict):
            return _deny("tenant_membership_row_invalid")
        if (membership.get("tenant_id") != tenant_id or membership.get("user_id") != user["id"]
            or membership.get("status") != "active"):
            return _deny("tenant_membership_scope_or_status_mismatch")
        if membership.get("role") not in ALLOWED_ROLES:
            return _deny("tenant_role_not_allowed")

        stage = "tenant_status"
        tenant_query = urllib.parse.urlencode({
            "select": "id,status",
            "id": "eq." + tenant_id,
            "status": "eq.active",
            "limit": "1",
        })
        status, tenants = _get_json(supabase_url + "/rest/v1/tenants?" + tenant_query, common)
        if status != 200:
            return _deny("tenant_status_http_error", status=status)
        if not isinstance(tenants, list) or len(tenants) != 1:
            return _deny("active_tenant_not_found", status=status)
        if not isinstance(tenants[0], dict) or tenants[0].get("id") != tenant_id or tenants[0].get("status") != "active":
            return _deny("active_tenant_row_invalid")

        return {"isAuthorized": True, "context": {
            "user_id": user["id"], "tenant_id": tenant_id, "role": membership["role"]
        }}
    except Exception as exc:
        # Do not include exception text: HTTP/client exceptions can contain URLs or headers.
        LOGGER.error("mpi_authorizer_error stage=%s error_type=%s", stage, type(exc).__name__)
        return {"isAuthorized": False}
