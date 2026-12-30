import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const IHS_SYSTEMS = [
  "https://fhir.kemkes.go.id/id/patient-ihs-number",
  "https://fhir.kemkes.go.id/id/ihs-number",
];
const ALLOWED_ROLES = new Set(["tenant_admin", "clinic_admin", "data_manager", "clinician", "reviewer"]);
const BRIDGE_HOST = "vpwt4mhknc.execute-api.ap-southeast-3.amazonaws.com";
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, apikey, x-client-info, content-type, x-supabase-api-version",
  "Access-Control-Max-Age": "86400",
  "Vary": "Origin",
};
const reply = (body: unknown, status = 200) => Response.json(body, {
  status, headers: { ...CORS, "Cache-Control": "no-store", Pragma: "no-cache" },
});
const isUuid = (value: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);

class VerificationError extends Error {
  constructor(readonly category: string, readonly upstreamStatus?: number) { super(category); }
}

const base64Url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");

async function sha256Hex(value: string) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function signAssertion(claims: Record<string, unknown>, secret: string) {
  if (new TextEncoder().encode(secret).length < 32) throw new VerificationError("bridge_assertion_secret_invalid");
  const header = base64Url(new TextEncoder().encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const payload = base64Url(new TextEncoder().encode(JSON.stringify(claims)));
  const input = header + "." + payload;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(input)));
  return input + "." + base64Url(signature);
}

async function readBoundedBody(body: ReadableStream<Uint8Array> | null, maxBytes: number) {
  if (!body) throw new VerificationError("aws_patient_bridge_empty_response");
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
        throw new VerificationError("aws_patient_bridge_response_too_large");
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

function normalizeName(value: unknown): string | null {
  const clean = (text: unknown) => typeof text === "string" ? text.trim().replace(/\s+/g, " ") : "";
  if (typeof value === "string") return clean(value).toLocaleLowerCase("id-ID") || null;
  const rows = Array.isArray(value) ? value : value && typeof value === "object" ? [value] : [];
  if (rows.length && rows.every((item) => typeof item === "string")) {
    const names = [...new Set(rows.map(clean).filter(Boolean).map((name) => name.toLocaleLowerCase("id-ID")))];
    return names.length === 1 ? names[0] : null;
  }
  const official = rows.filter((item: any) => item && typeof item === "object" && item.use === "official");
  const candidates = official.length ? official : rows.filter((item: any) => item && typeof item === "object");
  const names = candidates.map((item: any) => {
    const text = clean(item.text);
    if (text) return text;
    const given = Array.isArray(item.given) ? item.given.map(clean).filter(Boolean) : [];
    const family = clean(item.family);
    return [...given, family].filter(Boolean).join(" ");
  }).filter(Boolean);
  const unique = [...new Set(names.map((name) => name.toLocaleLowerCase("id-ID")))];
  return unique.length === 1 ? unique[0] : null;
}
function normalizeGender(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (["male", "m", "l", "laki-laki"].includes(normalized)) return "male";
  if (["female", "f", "p", "perempuan"].includes(normalized)) return "female";
  if (["other", "unknown"].includes(normalized)) return normalized;
  return null;
}

function compareField(local: string | null, remote: string | null) {
  if (!local || !remote) return "insufficient_data";
  return local === remote ? "match" : "mismatch";
}

async function callPatientGet(args: {
  tenantId: string; userId: string; role: string; localOrganizationId: string;
  satusehatOrganizationId: string; patientId: string; ihs: string;
  clientId: string; clientSecret: string; authToken: string;
}) {
  const endpoint = Deno.env.get("SATUSEHAT_AWS_MPI_LOOKUP_URL");
  const secret = Deno.env.get("SATUSEHAT_MPI_BRIDGE_ASSERTION_SECRET");
  if (!endpoint || !secret) throw new VerificationError("aws_patient_bridge_not_configured");
  let url: URL;
  try { url = new URL(endpoint); } catch { throw new VerificationError("aws_patient_bridge_url_invalid"); }
  if (url.protocol !== "https:" || url.hostname !== BRIDGE_HOST || url.port || url.username || url.password ||
      url.pathname !== "/mpi-lookup" || url.search || url.hash) {
    throw new VerificationError("aws_patient_bridge_url_invalid");
  }
  const now = Math.floor(Date.now() / 1000);
  const assertion = await signAssertion({
    iss: "satucore-mpi-lookup", aud: "satucore-mpi-lookup-bridge", purpose: "patient_get",
    sub: args.userId, tenant_id: args.tenantId, role: args.role,
    organization_id: args.localOrganizationId, satusehat_organization_id: args.satusehatOrganizationId,
    patient_id: args.patientId, ihs_hash: await sha256Hex(args.ihs),
    credential_fingerprint: await sha256Hex(args.clientId + ":" + args.clientSecret),
    jti: crypto.randomUUID(), iat: now, exp: now + 60,
  }, secret);
  const response = await fetch(url.toString(), {
    method: "POST",
    headers: {
      "Content-Type": "application/json", Accept: "application/json",
      Authorization: "Bearer " + args.authToken,
      "X-Satucore-Tenant-Id": args.tenantId,
      "X-Satucore-Local-Organization-Id": args.localOrganizationId,
      "X-Satucore-Organization-Id": args.satusehatOrganizationId,
      "X-Satucore-Bridge-Assertion": assertion,
    },
    body: JSON.stringify({ operation: "patient_get", patient_id: args.patientId, ihs_number: args.ihs }),
    redirect: "error", signal: AbortSignal.timeout(25000),
  });
  let result: any;
  try {
    result = JSON.parse(await readBoundedBody(response.body, 65536));
  } catch (error) {
    if (error instanceof VerificationError) throw error;
    throw new VerificationError("aws_patient_bridge_invalid_response", response.status);
  }
  if (!response.ok) throw new VerificationError("aws_patient_bridge_http_error", response.status);
  if (!result || result.success !== true || !["resource_found", "not_found"].includes(result.outcome)) {
    throw new VerificationError("aws_patient_bridge_invalid_response", response.status);
  }
  if (result.outcome === "not_found") {
    if (result.patient !== null) throw new VerificationError("aws_patient_bridge_patient_invalid", response.status);
    return { outcome: "not_found", patient: null };
  }
  const patient = result.patient;
  if (!patient || typeof patient !== "object" || Array.isArray(patient) || patient.id !== args.ihs ||
      patient.resourceType !== "Patient" || !Array.isArray(patient.name)) {
    throw new VerificationError("aws_patient_bridge_patient_invalid", response.status);
  }
  return { outcome: "resource_found", patient };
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

  const length = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(length) && length > 8192) return reply({ success: false, error: "Request body too large." }, 413);
  const raw = await req.text();
  if (!raw || new TextEncoder().encode(raw).length > 8192) return reply({ success: false, error: "Request body missing or too large." }, 413);
  let input: any;
  try { input = JSON.parse(raw); } catch { return reply({ success: false, error: "Valid JSON is required." }, 400); }
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).some((key) => !["tenant_id", "patient_id"].includes(key))) {
    return reply({ success: false, error: "Only tenant_id and patient_id are accepted." }, 400);
  }
  const tenantId = String(input.tenant_id ?? "").trim();
  const patientId = String(input.patient_id ?? "").trim();
  if (!isUuid(tenantId) || !isUuid(patientId)) return reply({ success: false, error: "Valid tenant_id and patient_id are required." }, 400);

  const admin = createClient(supabaseUrl, serviceKey);
  const { data: membership, error: membershipError } = await admin.from("tenant_members")
    .select("tenant_id,user_id,role,status").eq("tenant_id", tenantId).eq("user_id", auth.user.id)
    .eq("status", "active").maybeSingle();
  if (membershipError) return reply({ success: false, stage: "authorization", error: "Could not verify tenant membership." }, 500);
  if (!membership || !ALLOWED_ROLES.has(membership.role)) return reply({ success: false, stage: "authorization", error: "Active authorized tenant membership is required." }, 403);

  const audit = async (event: string, outcome: "success" | "failure" | "blocked" | "pending", metadata: Record<string, unknown> = {}) => {
    const { error } = await admin.from("audit_logs").insert({
      tenant_id: tenantId, actor_user_id: auth.user.id,
      action: "satusehat.patient_ihs_verification", entity_type: "patient", entity_id: patientId,
      outcome, metadata: { environment: "sandbox", event, ...metadata },
    });
    if (error) throw new VerificationError("audit_persistence_failed");
  };

  const diagnosticId = crypto.randomUUID();
  let stage = "patient_scope";
  try {
    const { data: patient, error: patientError } = await admin.from("patients")
      .select("id,tenant_id,organization_id,active,name,birth_date,administrative_gender")
      .eq("id", patientId).eq("tenant_id", tenantId).maybeSingle();
    if (patientError) throw new VerificationError("patient_scope_query_failed");
    if (!patient || !patient.active || !patient.organization_id) return reply({ success: false, stage, error: "Active tenant Patient with facility Organization was not found." }, 404);

    stage = "ihs_identifier";
    const { data: ihsRows, error: ihsError } = await admin.from("patient_identifiers")
      .select("id,system,value").eq("tenant_id", tenantId).eq("patient_id", patientId)
      .in("system", IHS_SYSTEMS);
    if (ihsError) throw new VerificationError("patient_ihs_query_failed");
    const validIhs = (ihsRows ?? []).filter((row: any) => typeof row.value === "string" && /^P[0-9]{11}$/.test(row.value.trim()));
    const distinctIhs = [...new Set(validIhs.map((row: any) => row.value.trim()))];
    if (distinctIhs.length !== 1) {
      await audit("ihs_missing_or_ambiguous", "blocked", { reason: distinctIhs.length ? "multiple_ihs_values" : "ihs_missing" });
      return reply({ success: false, outcome: distinctIhs.length ? "manual_review" : "ihs_required", can_link: false }, 409);
    }
    const ihs = distinctIhs[0];

    stage = "sandbox_connection";
    const { data: connections, error: connectionError } = await admin.from("satusehat_connections")
      .select("id,organization_id,client_id_reference,client_secret_reference,connection_status,environment")
      .eq("tenant_id", tenantId).eq("organization_id", patient.organization_id).eq("environment", "sandbox");
    if (connectionError) throw new VerificationError("sandbox_connection_query_failed");
    if (!connections || connections.length !== 1 || connections[0].connection_status !== "tested") {
      await audit("sandbox_connection_unavailable", "blocked", { reason: "connection_missing_ambiguous_or_not_tested" });
      return reply({ success: false, outcome: "sandbox_connection_unavailable", can_link: false }, 409);
    }
    const connection = connections[0];

    stage = "facility_configuration";
    const { data: organization, error: orgError } = await admin.from("organizations")
      .select("id,tenant_id,satusehat_organization_id,active").eq("id", patient.organization_id)
      .eq("tenant_id", tenantId).maybeSingle();
    if (orgError || !organization?.active || !organization.satusehat_organization_id) {
      await audit("facility_not_configured", "blocked", { connection_id: connection.id });
      return reply({ success: false, outcome: "facility_not_configured", can_link: false }, 409);
    }
    const clientId = connection.client_id_reference ? Deno.env.get(connection.client_id_reference) : undefined;
    const clientSecret = connection.client_secret_reference ? Deno.env.get(connection.client_secret_reference) : undefined;
    const assertionSecret = Deno.env.get("SATUSEHAT_MPI_BRIDGE_ASSERTION_SECRET");
    if (!clientId || !clientSecret || !assertionSecret) {
      await audit("bridge_or_facility_credentials_missing", "blocked", { connection_id: connection.id });
      return reply({ success: false, outcome: "bridge_configuration_incomplete", can_link: false }, 409);
    }

    stage = "aws_patient_get";
    await audit("patient_get_started", "pending", { connection_id: connection.id, ihs_systems: IHS_SYSTEMS.filter((system) => validIhs.some((row: any) => row.system === system)) });
    const result = await callPatientGet({
      tenantId, userId: auth.user.id, role: membership.role, localOrganizationId: patient.organization_id,
      satusehatOrganizationId: organization.satusehat_organization_id, patientId, ihs,
      clientId, clientSecret, authToken: authorization.slice(7),
    });
    if (result.outcome === "not_found") {
      await audit("patient_not_found", "success", { connection_id: connection.id });
      return reply({ success: true, outcome: "not_found", can_link: false });
    }

    stage = "demographic_comparison";
    const remote = result.patient;
    const localName = normalizeName(patient.name);
    const remoteName = normalizeName(remote.name);
    const localBirth = typeof patient.birth_date === "string" ? patient.birth_date.slice(0, 10) : null;
    const remoteBirth = typeof remote.birthDate === "string" ? remote.birthDate : null;
    const localGender = normalizeGender(patient.administrative_gender);
    const remoteGender = normalizeGender(remote.gender);
    const comparison = {
      name: compareField(localName, remoteName),
      birth_date: compareField(localBirth, remoteBirth),
      gender: compareField(localGender, remoteGender),
    };
    const values = Object.values(comparison);
    const outcome = values.includes("mismatch") ? "demographic_mismatch" :
      values.every((value) => value === "match") ? "demographic_match" : "insufficient_data";
    await audit(outcome, outcome === "demographic_match" ? "success" : outcome === "demographic_mismatch" ? "blocked" : "pending", {
      connection_id: connection.id, comparison,
    });
    return reply({
      success: true, outcome, resource_found: true, ihs_verified: true,
      comparison, can_link: false, requires_human_review: true, diagnostic_id: diagnosticId,
    });
  } catch (error) {
    const category = error instanceof VerificationError ? error.category : "verification_failed";
    const status = error instanceof VerificationError ? error.upstreamStatus : undefined;
    console.error(JSON.stringify({ event: "patient_ihs_verification_failed", diagnostic_id: diagnosticId, stage, category, ...(status ? { upstream_status: status } : {}) }));
    try { await audit("verification_failed", "failure", { diagnostic_id: diagnosticId, stage, reason: category, ...(status ? { upstream_status: status } : {}) }); } catch { /* fail closed */ }
    return reply({ success: false, stage, category, diagnostic_id: diagnosticId, error: "Sandbox Patient verification failed. Use the diagnostic ID to correlate sanitized server logs." }, 502);
  }
});
