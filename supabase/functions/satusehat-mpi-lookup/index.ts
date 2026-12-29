import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const NIK_SYSTEM = "https://fhir.kemkes.go.id/id/nik";
const SOURCE_NIK_SYSTEM = "urn:satucore:source-nik";
const MPI_IHS_SYSTEM = "https://fhir.kemkes.go.id/id/ihs-number";
const IHS_SYSTEM = "https://fhir.kemkes.go.id/id/ihs-number";
const ALLOWED_ROLES = new Set(["tenant_admin", "clinic_admin", "data_manager", "clinician", "reviewer"]);
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, apikey, x-client-info, content-type, x-supabase-api-version",
  "Access-Control-Max-Age": "86400", "Vary": "Origin"
};
const reply = (body: unknown, status = 200) => Response.json(body, { status, headers: { ...CORS, "Cache-Control": "no-store", Pragma: "no-cache" } });
const isUuid = (v: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);
class DiagnosticError extends Error { constructor(readonly category: string, readonly providerHttpStatus?: number) { super(category); } }
const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
async function sha256Hex(value: string) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return [...digest].map((v) => v.toString(16).padStart(2, "0")).join("");
}
async function signBridgeAssertion(claims: Record<string, unknown>, secret: string) {
  if (new TextEncoder().encode(secret).length < 32) throw new DiagnosticError("bridge_assertion_secret_invalid");
  const head = b64url(new TextEncoder().encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const body = b64url(new TextEncoder().encode(JSON.stringify(claims)));
  const input = head + "." + body;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(input)));
  return input + "." + b64url(signature);
}
async function readBoundedBody(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  errorCategory = "aws_mpi_bridge_invalid_response",
  providerStatus?: number
): Promise<string> {
  if (!body) throw new DiagnosticError(errorCategory, providerStatus);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new DiagnosticError(errorCategory === "request_body_invalid" ? errorCategory : "aws_mpi_bridge_response_too_large", providerStatus);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder("utf-8", { fatal: true }).decode(merged);
}

async function callAwsMpiBridge(args: {
  tenantId: string; userId: string; role: string; localOrganizationId: string;
  satusehatOrganizationId: string; patientId: string; nik: string; clientId: string;
  clientSecret: string; authToken: string;
}) {
  const endpoint = Deno.env.get("SATUSEHAT_AWS_MPI_LOOKUP_URL");
  const secret = Deno.env.get("SATUSEHAT_MPI_BRIDGE_ASSERTION_SECRET");
  if (!endpoint || !secret) throw new DiagnosticError("aws_mpi_bridge_not_configured");
  let url: URL;
  try { url = new URL(endpoint); } catch { throw new DiagnosticError("aws_mpi_bridge_url_invalid"); }
  if (url.protocol !== "https:" || url.hostname !== "vpwt4mhknc.execute-api.ap-southeast-3.amazonaws.com" ||
      url.port || url.username || url.password || url.pathname !== "/mpi-lookup" || url.search || url.hash) {
    throw new DiagnosticError("aws_mpi_bridge_url_invalid");
  }
  const now = Math.floor(Date.now() / 1000);
  const assertion = await signBridgeAssertion({
    iss: "satucore-mpi-lookup", aud: "satucore-mpi-lookup-bridge", purpose: "mpi_lookup",
    sub: args.userId, tenant_id: args.tenantId, role: args.role,
    organization_id: args.localOrganizationId, satusehat_organization_id: args.satusehatOrganizationId,
    patient_id: args.patientId, nik_hash: await sha256Hex(args.nik),
    credential_fingerprint: await sha256Hex(args.clientId + ":" + args.clientSecret),
    jti: crypto.randomUUID(),
    iat: now, exp: now + 60
  }, secret);
  const response = await fetch(url.toString(), {
    method: "POST",
    headers: {
      "Content-Type": "application/json", Accept: "application/json",
      Authorization: "Bearer " + args.authToken,
      "X-Satucore-Tenant-Id": args.tenantId,
      "X-Satucore-Local-Organization-Id": args.localOrganizationId,
      "X-Satucore-Organization-Id": args.satusehatOrganizationId,
      "X-Satucore-Bridge-Assertion": assertion
    },
    body: JSON.stringify({ operation: "mpi_lookup", patient_id: args.patientId, nik: args.nik }),
    redirect: "error", signal: AbortSignal.timeout(25000)
  });
  let result: any = null;
  try { result = JSON.parse(await readBoundedBody(response.body, 65536, "aws_mpi_bridge_invalid_response", response.status)); } catch (error) {
    if (error instanceof DiagnosticError) throw error;
    throw new DiagnosticError("aws_mpi_bridge_invalid_response", response.status);
  }
  if (!response.ok) throw new DiagnosticError("aws_mpi_bridge_http_error", response.status);
  if (!result || result.success !== true || !Number.isInteger(result.match_count) ||
      result.match_count < 0 || result.match_count > 100 ||
      !Array.isArray(result.ihs_numbers) || result.ihs_numbers.length > 100 ||
      result.ihs_numbers.some((v: unknown) => typeof v !== "string" || !/^[A-Za-z0-9]{1,64}$/.test(v)) ||
      new Set(result.ihs_numbers).size !== result.ihs_numbers.length) {
    throw new DiagnosticError("aws_mpi_bridge_invalid_response", response.status);
  }
  return { count: result.match_count as number, ihsNumbers: result.ihs_numbers as string[] };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return reply({ success: false, error: "POST required." }, 405);

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !anonKey || !serviceKey) {
    return reply({ success: false, stage: "configuration", error: "Supabase runtime configuration is incomplete." }, 500);
  }

  const authorization = req.headers.get("Authorization") ?? "";
  if (!authorization.startsWith("Bearer ")) return reply({ success: false, error: "Authentication required." }, 401);
  const userClient = createClient(supabaseUrl, anonKey, { global: { headers: { Authorization: authorization } } });
  const { data: auth, error: authError } = await userClient.auth.getUser();
  if (authError || !auth.user) return reply({ success: false, error: "Invalid user session." }, 401);

  const contentLength = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > 16384) return reply({ success: false, error: "Request body is too large." }, 413);
  let rawInput = "";
  try { rawInput = await readBoundedBody(req.body, 16384, "request_body_invalid"); } catch {
    return reply({ success: false, error: "Request body is missing or too large." }, 413);
  }
  if (!rawInput) return reply({ success: false, error: "A JSON request body is required." }, 400);
  let input: any;
  try { input = JSON.parse(rawInput); } catch { return reply({ success: false, error: "A valid JSON request body is required." }, 400); }
  if (!input || typeof input !== "object" || Array.isArray(input)) return reply({ success: false, error: "A JSON request body is required." }, 400);
  const tenantId = String(input.tenant_id ?? "").trim();
  const patientId = String(input.patient_id ?? "").trim();
  const action = String(input.action ?? "lookup").trim();
  if (!isUuid(tenantId) || !isUuid(patientId)) return reply({ success: false, error: "Valid tenant_id and patient_id are required." }, 400);
  if (!["lookup", "confirm_match"].includes(action)) return reply({ success: false, error: "Unsupported MPI action." }, 400);

  const admin = createClient(supabaseUrl, serviceKey);
  const { data: membership, error: membershipError } = await admin.from("tenant_members")
    .select("tenant_id,user_id,role,status").eq("tenant_id", tenantId).eq("user_id", auth.user.id)
    .eq("status", "active").maybeSingle();
  if (membershipError) return reply({ success: false, stage: "authorization", error: "Could not verify tenant membership." }, 500);
  if (!membership || !ALLOWED_ROLES.has(membership.role)) return reply({ success: false, stage: "authorization", error: "Active authorized tenant membership is required." }, 403);

  const audit = async (event: string, outcome: "success" | "failure" | "blocked" | "pending", metadata: Record<string, unknown> = {}) => {
    const { error } = await admin.from("audit_logs").insert({
      tenant_id: tenantId, actor_user_id: auth.user.id,
      action: action === "lookup" ? "satusehat.patient_mpi_lookup" : "satusehat.patient_mpi_match_confirmed",
      entity_type: "patient", entity_id: patientId, outcome,
      metadata: { environment: "sandbox", event, ...metadata }
    });
    if (error) throw new Error("Audit persistence failed.");
  };

  let diagnosticStage = "patient_scope";
  const diagnosticId = crypto.randomUUID();
  try {
    const { data: patient, error: patientError } = await admin.from("patients")
      .select("id,tenant_id,organization_id,active").eq("id", patientId).eq("tenant_id", tenantId).maybeSingle();
    if (patientError) return reply({ success: false, stage: "patient_scope", error: "Could not load the tenant Patient." }, 500);
    if (!patient || !patient.active || !patient.organization_id) return reply({ success: false, stage: "patient_scope", error: "Active Patient with a facility Organization was not found." }, 404);

    diagnosticStage = "patient_identifier";
    const { data: nikRows, error: nikError } = await admin.from("patient_identifiers")
      .select("id,system,value").eq("tenant_id", tenantId).eq("patient_id", patientId).in("system", [NIK_SYSTEM, SOURCE_NIK_SYSTEM]);
    if (nikError) return reply({ success: false, stage: "patient_identifier", error: "Could not load the Patient NIK identifier." }, 500);
    const preferredNikRows = (nikRows ?? []).filter((row: any) => row.system === NIK_SYSTEM);
    const sourceNikRows = (nikRows ?? []).filter((row: any) => row.system === SOURCE_NIK_SYSTEM);
    const selectedNikRows = preferredNikRows.length ? preferredNikRows : sourceNikRows;
    if (selectedNikRows.length !== 1) {
      await audit("nik_identifier_unavailable", "blocked", { reason: nikRows?.length ? "multiple_nik_identifiers" : "nik_identifier_missing" });
      return reply({ success: false, outcome: nikRows?.length ? "manual_review" : "nik_required",
        error: nikRows?.length ? "Multiple NIK identifiers exist; manual review is required." : "A mapped NIK identifier is required." }, 409);
    }
    const nik = String(selectedNikRows[0].value ?? "").trim();
    if (!/^\d{16}$/.test(nik)) {
      await audit("nik_format_invalid", "blocked", { reason: "nik_format_invalid" });
      return reply({ success: false, outcome: "invalid_nik", error: "The stored NIK must contain exactly 16 digits." }, 422);
    }

    diagnosticStage = "sandbox_connection";
    const { data: connections, error: connectionError } = await admin.from("satusehat_connections")
      .select("id,organization_id,client_id_reference,client_secret_reference,connection_status,environment")
      .eq("tenant_id", tenantId).eq("organization_id", patient.organization_id).eq("environment", "sandbox");
    if (connectionError) return reply({ success: false, stage: "configuration", error: "Could not load the facility Sandbox connection." }, 500);
    if (!connections || connections.length !== 1) {
      await audit("sandbox_connection_not_unique", "blocked", { reason: "sandbox_connection_not_unique" });
      return reply({ success: false, error: "Exactly one Sandbox connection for the Patient facility is required." }, 409);
    }
    const connection = connections[0];
    if (connection.connection_status !== "tested") {
      await audit("sandbox_connection_not_tested", "blocked", { connection_id: connection.id });
      return reply({ success: false, error: "Sandbox connection must pass facility preflight before MPI lookup." }, 409);
    }
    diagnosticStage = "facility_configuration";
    const { data: organization, error: orgError } = await admin.from("organizations")
      .select("id,tenant_id,satusehat_organization_id,active").eq("id", patient.organization_id)
      .eq("tenant_id", tenantId).maybeSingle();
    if (orgError || !organization?.active || !organization.satusehat_organization_id) {
      await audit("facility_not_configured", "blocked", { connection_id: connection.id });
      return reply({ success: false, error: "Active facility Organization with SATUSEHAT Organization ID is required." }, 409);
    }
    diagnosticStage = "credential_resolution";
    const clientId = connection.client_id_reference ? Deno.env.get(connection.client_id_reference) : undefined;
    const clientSecret = connection.client_secret_reference ? Deno.env.get(connection.client_secret_reference) : undefined;
    if (!clientId || !clientSecret) {
      await audit("sandbox_credentials_missing", "blocked", { connection_id: connection.id });
      return reply({ success: false, error: "Sandbox credential references are not configured in Edge Function Secrets." }, 409);
    }

    diagnosticStage = "audit_start";
    await audit(action === "lookup" ? "mpi_lookup_started" : "mpi_confirmation_started", "pending", { connection_id: connection.id, nik_source: selectedNikRows[0].system });
    diagnosticStage = "oauth";
    diagnosticStage = "aws_mpi_bridge";
    const result = await callAwsMpiBridge({
      tenantId, userId: auth.user.id, role: membership.role,
      localOrganizationId: patient.organization_id,
      satusehatOrganizationId: organization.satusehat_organization_id,
      patientId, nik, clientId, clientSecret, authToken: authorization.slice(7)
    });

    if (action === "lookup") {
      if (result.count === 0) {
        await audit("not_found", "success", { match_count: 0, connection_id: connection.id });
        return reply({ success: true, action, outcome: "not_found", match_count: 0, ihs_number: null, can_confirm_match: false });
      }
      if (result.count !== 1 || result.ihsNumbers.length !== 1) {
        await audit("manual_review", "blocked", { match_count: result.count, distinct_ihs_count: result.ihsNumbers.length, connection_id: connection.id });
        return reply({ success: true, action, outcome: "manual_review", match_count: result.count, ihs_number: null, can_confirm_match: false });
      }
      await audit("match_found", "success", { match_count: 1, connection_id: connection.id });
      return reply({ success: true, action, outcome: "match_found", match_count: 1, ihs_number: result.ihsNumbers[0], can_confirm_match: true });
    }

    const selectedIhs = String(input.ihs_number ?? "").trim();
    if (!/^[A-Za-z0-9]{1,64}$/.test(selectedIhs) || result.count !== 1 ||
        result.ihsNumbers.length !== 1 || result.ihsNumbers[0] !== selectedIhs) {
      await audit("confirmation_result_mismatch", "blocked", { reason: "selected_ihs_not_unique_current_mpi_result", connection_id: connection.id });
      return reply({ success: false, stage: "confirmation", error: "The selected IHS is not the unique current MPI result. Run lookup again and review the result." }, 409);
    }

    diagnosticStage = "ihs_confirmation";
    const { data: linked, error: linkError } = await admin.rpc("confirm_satusehat_patient_ihs", {
      p_tenant_id: tenantId, p_patient_id: patientId, p_organization_id: patient.organization_id,
      p_connection_id: connection.id, p_ihs_number: selectedIhs, p_actor_user_id: auth.user.id
    });
    if (linkError || !linked?.success) {
      await audit("confirmation_persistence_failed", "failure", { reason: "atomic_ihs_link_rpc_failed", connection_id: connection.id });
      return reply({ success: false, stage: "identifier_link", error: "The confirmed IHS could not be saved atomically. No success is reported." }, 409);
    }
    return reply({ success: true, action, outcome: "linked", patient_id: patientId, ihs_number: selectedIhs, verification_status: "verified" });
  } catch (error) {
    const category = error instanceof DiagnosticError ? error.category : (error instanceof Error && error.message === "Audit persistence failed." ? "audit_persistence_failed" : "provider_or_database_error");
    const providerHttpStatus = error instanceof DiagnosticError ? error.providerHttpStatus : undefined;
    console.error(JSON.stringify({ event: "satusehat_mpi_failure", diagnostic_id: diagnosticId, stage: diagnosticStage, category, ...(providerHttpStatus ? { provider_http_status: providerHttpStatus } : {}) }));
    try { await audit("sandbox_mpi_failed", "failure", { reason: category, diagnostic_id: diagnosticId, stage: diagnosticStage, ...(providerHttpStatus ? { provider_http_status: providerHttpStatus } : {}) }); } catch { /* sanitized fallback only */ }
    return reply({ success: false, stage: diagnosticStage, category, diagnostic_id: diagnosticId, error: "Sandbox MPI operation failed. Use the diagnostic ID to correlate sanitized server logs." }, 502);
  }
});
