import json
import os
import urllib.error
import urllib.parse
import urllib.request

ALLOWED_ROLES = {"tenant_admin", "clinic_admin", "data_manager", "clinician", "reviewer", "submitter"}


def _get_json(url, headers, timeout=5):
    request = urllib.request.Request(url, headers=headers, method="GET")
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read(65536)
            return response.status, json.loads(raw.decode("utf-8"))
    except urllib.error.HTTPError as exc:
        return exc.code, None


def lambda_handler(event, context):
    # Fail closed. Never log bearer tokens, NIKs or clinical data.
    try:
        headers = {str(k).lower(): str(v) for k, v in (event.get("headers") or {}).items()}
        bearer = headers.get("authorization", "")
        tenant_id = headers.get("x-satucore-tenant-id", "").strip()
        if not bearer.startswith("Bearer ") or not tenant_id:
            return {"isAuthorized": False}
        supabase_url = os.environ["SUPABASE_URL"].rstrip("/")
        anon_key = os.environ["SUPABASE_ANON_KEY"]
        common = {"apikey": anon_key, "Authorization": bearer, "Accept": "application/json"}
        status, user = _get_json(supabase_url + "/auth/v1/user", common)
        if status != 200 or not isinstance(user, dict) or not user.get("id"):
            return {"isAuthorized": False}
        query = urllib.parse.urlencode({
            "select": "tenant_id,user_id,role,status",
            "tenant_id": "eq." + tenant_id,
            "user_id": "eq." + str(user["id"]),
            "status": "eq.active",
            "limit": "1",
        })
        status, rows = _get_json(supabase_url + "/rest/v1/tenant_members?" + query, common)
        if status != 200 or not isinstance(rows, list) or len(rows) != 1:
            return {"isAuthorized": False}
        membership = rows[0]
        if (membership.get("tenant_id") != tenant_id or membership.get("user_id") != user["id"]
            or membership.get("status") != "active" or membership.get("role") not in ALLOWED_ROLES):
            return {"isAuthorized": False}
        tenant_query = urllib.parse.urlencode({"select": "id,status", "id": "eq." + tenant_id, "status": "eq.active", "limit": "1"})
        status, tenants = _get_json(supabase_url + "/rest/v1/tenants?" + tenant_query, common)
        if status != 200 or not isinstance(tenants, list) or len(tenants) != 1 or tenants[0].get("status") != "active":
            return {"isAuthorized": False}
        return {"isAuthorized": True, "context": {
            "user_id": user["id"], "tenant_id": tenant_id, "role": membership["role"]
        }}
    except Exception:
        return {"isAuthorized": False}
