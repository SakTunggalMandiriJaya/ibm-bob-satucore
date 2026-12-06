import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, x-client-info, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS", "Cache-Control": "no-store" };\nconst reply = (body: unknown, status = 200) => Response.json(body, { status, headers: CORS });
function b64url(bytes: Uint8Array) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}
async function sha256(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function sign(claims: Record<string, string | number>) {
  const secret = Deno.env.get("SATUSEHAT_BRIDGE_ASSERTION_SECRET") ?? "";
  if (new TextEncoder().encode(secret).length < 32) throw new Error("Bridge assertion secret unavailable");
  const header = b64url(new TextEncoder().encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const payload = b64url(new TextEncoder().encode(JSON.stringify(claims)));
  const input = header + "." + payload;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(input)));
  return input + "." + b64url(signature);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return reply({ success: false, error: "POST required" }, 405);
  const url = Deno.env.get("SUPABASE_URL"), anon = Deno.env.get("SUPABASE_ANON_KEY"), service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !anon || !service) return reply({ success: false, stage: "configuration", error: "Supabase runtime configuration missing" }, 500);
  const authHeader = req.headers.get("Authorization") ?? "";
  if (!authHeader.startsWith("Bearer ")) return reply({ success: false, error: "Authentication required" }, 401);
  const userClient = createClient(url, anon, { global: { headers: { Authorization: authHeader } } });
  const { data: { user }, error: authError } = await userClient.auth.getUser();
  if (authError || !user) return reply({ success: false, error: "Invalid user session" }, 401);
  const admin = createClient(url, service, { auth: { persistSession: false, autoRefreshToken: false } });
  const input = await req.json().catch(() => null);
  const tenantId = String(input?.tenant_id ?? "").trim();
  const organizationId = String(input?.organization_id ?? "").trim();
  if (!/^[0-9a-f-]{36}$/i.test(tenantId) || !/^[0-9a-f-]{36}$/i.test(organizationId))
    return reply({ success: false, error: "Valid tenant_id and organization_id are required" }, 400);
  const { data: member, error: memberError } = await admin.from("tenant_members").select("role,status")
    .eq("tenant_id", tenantId).eq("user_id", user.id).maybeSingle();
  if (memberError) return reply({ success: false, stage: "authorization", error: "Could not verify tenant membership" }, 500);
  if (!member || member.status !== "active" || !["tenant_admin", "clinic_admin", "data_manager"].includes(member.role))
    return reply({ success: false, stage: "authorization", error: "Active facility-preflight administrator membership required" }, 403);
  const { data: tenant, error: tenantError } = await admin.from("tenants").select("id,status").eq("id", tenantId).maybeSingle();
  if (tenantError || tenant?.status !== "active") return reply({ success: false, stage: "authorization", error: "Active tenant required" }, 403);
  const { data: org, error: orgError } = await admin.from("organizations")
    .select("id,tenant_id,satusehat_organization_id,active").eq("id", organizationId).eq("tenant_id", tenantId).maybeSingle();
  if (orgError || !org?.active || !org.satusehat_organization_id)
    return reply({ success: false, stage: "facility_scope", error: "Active local facility with SATUSEHAT Organization ID is required" }, 409);
  const { data: connections, error: connectionError } = await admin.from("satusehat_connections")
    .select("id,tenant_id,organization_id,environment,client_id_reference,client_secret_reference")
    .eq("tenant_id", tenantId).eq("organization_id", organizationId).eq("environment", "sandbox");
  if (connectionError || !connections || connections.length !== 1)
    return reply({ success: false, stage: "configuration", error: "Exactly one Sandbox connection for this facility is required" }, 409);
  const connection = connections[0];
  if (!connection.client_id_reference || !connection.client_secret_reference)
    return reply({ success: false, stage: "credentials", error: "Facility credential references are missing" }, 409);
  const clientId = Deno.env.get(connection.client_id_reference), clientSecret = Deno.env.get(connection.client_secret_reference);
  if (!clientId || !clientSecret) return reply({ success: false, stage: "credentials", error: "Facility Sandbox credentials are not configured in Edge Function Secrets" }, 409);
  const fingerprint = await sha256(clientId + ":" + clientSecret);
  const assertionSecret = Deno.env.get("SATUSEHAT_BRIDGE_ASSERTION_SECRET") ?? "";
  if (new TextEncoder().encode(assertionSecret).length < 32) return reply({ success: false, stage: "configuration", error: "Bridge assertion secret is not configured" }, 500);
  const bridgeUrl = Deno.env.get("SATUSEHAT_AWS_FACILITY_PREFLIGHT_URL") ?? "";
  let parsed: URL;
  try { parsed = new URL(bridgeUrl); } catch { return reply({ success: false, stage: "configuration", error: "AWS facility preflight URL is not configured" }, 409); }
  if (parsed.protocol !== "https:" || parsed.hostname !== "vpwt4mhknc.execute-api.ap-southeast-3.amazonaws.com" ||
      parsed.pathname !== "/facility-preflight" || parsed.search || parsed.hash)
    return reply({ success: false, stage: "configuration", error: "Only the approved Sandbox facility-preflight route is permitted" }, 409);
  const now = Math.floor(Date.now() / 1000);
  let assertion: string;
  try {
    assertion = await sign({
      iss: "satucore-facility-preflight", aud: "satucore-facility-preflight-bridge", purpose: "facility_preflight",
      sub: user.id, tenant_id: tenantId, role: member.role, organization_id: organizationId,
      satusehat_organization_id: org.satusehat_organization_id, credential_fingerprint: fingerprint,
      iat: now, exp: now + 60
    });
  } catch { return reply({ success: false, stage: "configuration", error: "Could not authorize facility preflight" }, 500); }
  let upstream: Response;
  try {
    upstream = await fetch(bridgeUrl, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(35000),
      headers: {
        Authorization: authHeader, "Content-Type": "application/json", "x-satucore-tenant-id": tenantId,
        "x-satucore-local-organization-id": organizationId,
        "x-satucore-organization-id": org.satusehat_organization_id,
        "x-satucore-bridge-assertion": assertion
      },
      body: JSON.stringify({ operation: "facility_preflight" })
    });
  } catch {
    await admin.from("satusehat_connections").update({ connection_status: "error", last_tested_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      .eq("id", connection.id).eq("tenant_id", tenantId).eq("organization_id", organizationId);
    return reply({ success: false, stage: "aws_bridge", error: "AWS facility preflight transport failed; no Patient request was sent" }, 502);
  }
  const result = await upstream.json().catch(() => ({}));
  const verified = upstream.ok && result?.success === true && result?.stage === "facility_preflight" &&
    result?.tenant_id === tenantId && result?.organization_id === organizationId &&
    result?.satusehat_organization_id === org.satusehat_organization_id &&
    result?.credential_fingerprint === fingerprint && result?.organization_verified === true &&
    result?.fhir_version === "4.0.1" && result?.environment === "sandbox";
  if (!verified) {
    await admin.from("satusehat_connections").update({ connection_status: "error", last_tested_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      .eq("id", connection.id).eq("tenant_id", tenantId).eq("organization_id", organizationId);
    return reply({ success: false, stage: result?.stage ?? "verification", upstream_http_status: upstream.status,
      error: result?.error ?? "AWS facility preflight did not verify the exact facility and Sandbox FHIR R4 context" }, 502);
  }
  const checkedAt = new Date().toISOString();
  const { error: updateError } = await admin.from("satusehat_connections").update({
    connection_status: "tested", last_tested_at: checkedAt, updated_at: checkedAt
  }).eq("id", connection.id).eq("tenant_id", tenantId).eq("organization_id", organizationId);
  if (updateError) return reply({ success: false, stage: "persistence", error: "Preflight passed but connection status could not be persisted; inspect before retrying" }, 500);
  const { error: auditError } = await admin.from("audit_logs").insert({
    tenant_id: tenantId, actor_user_id: user.id, action: "satusehat.sandbox_facility_preflight",
    entity_type: "satusehat_connection", entity_id: connection.id, outcome: "success",
    metadata: { environment: "sandbox", organization_id: organizationId,
      satusehat_organization_id: org.satusehat_organization_id,
      oauth_http_status: result.oauth_http_status, fhir_metadata_http_status: result.fhir_metadata_http_status,
      organization_http_status: result.organization_http_status, fhir_version: result.fhir_version }
  });
  if (auditError) return reply({ success: false, stage: "audit_persistence", error: "Preflight passed and connection was marked tested, but audit persistence failed; reconcile audit before submission" }, 500);
  return reply({ success: true, stage: "facility_preflight", environment: "sandbox",
    oauth_http_status: result.oauth_http_status, fhir_metadata_http_status: result.fhir_metadata_http_status,
    organization_http_status: result.organization_http_status, fhir_version: result.fhir_version,
    organization_verified: true, patient_submission_enabled: false }, 200);
});
