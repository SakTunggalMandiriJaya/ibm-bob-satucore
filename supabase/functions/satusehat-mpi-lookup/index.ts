import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const BASE = "https://api-satusehat-stg.dto.kemkes.go.id";
const FHIR = `${BASE}/fhir-r4/v1`;
const NIK_SYSTEM = "https://fhir.kemkes.go.id/id/nik";
const IHS_SYSTEM = "https://fhir.kemkes.go.id/id/ihs-number";
const ALLOWED_ROLES = new Set(["tenant_admin", "clinic_admin", "data_manager", "clinician", "reviewer"]);
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, apikey, x-client-info, content-type, x-supabase-api-version",
  "Access-Control-Max-Age": "86400",
  "Vary": "Origin"
};

const reply = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { ...CORS, "Cache-Control": "no-store", Pragma: "no-cache" } });

const isUuid = (value: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);

type PatientSearch = {
  count: number;
  ihsNumbers: string[];
};

async function getSandboxToken(clientId: string, clientSecret: string) {
  const response = await fetch(`${BASE}/oauth2/v1/accesstoken?grant_type=client_credentials`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret }),
    redirect: "error",
    signal: AbortSignal.timeout(20000)
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || typeof body.access_token !== "string") {
    throw new Error(`Sandbox OAuth2 failed (HTTP ${response.status}).`);
  }
  return body.access_token as string;
}

async function searchPatientByNik(nik: string, token: string): Promise<PatientSearch> {
  const query = new URLSearchParams({ identifier: `${NIK_SYSTEM}|${nik}` });
  const response = await fetch(`${FHIR}/Patient?${query.toString()}`, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}`, Accept: "application/fhir+json" },
    redirect: "error",
    signal: AbortSignal.timeout(20000)
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error(`Sandbox Patient search failed (HTTP ${response.status}).`);
  if (!body || body.resourceType !== "Bundle" || !Array.isArray(body.entry)) {
    throw new Error("Sandbox returned an unexpected Patient search response.");
  }

  const ihs = new Set<string>();
  for (const entry of body.entry) {
    const patient = entry?.resource;
    if (patient?.resourceType !== "Patient") continue;
    const identifiers = Array.isArray(patient.identifier) ? patient.identifier : [];
    const fromIdentifier = identifiers
      .filter((item: any) => item?.system === IHS_SYSTEM && typeof item?.value === "string")
      .map((item: any) => item.value.trim())
      .filter((value: string) => value.length > 0);
    const patientId = typeof patient.id === "string" ? patient.id.trim() : "";
    const candidates = fromIdentifier.length ? fromIdentifier : (patientId ? [patientId] : []);
    for (const value of candidates) ihs.add(value);
  }

  return { count: Number.isInteger(body.total) ? body.total : body.entry.length, ihsNumbers: [...ihs] };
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

  const input = await req.json().catch(() => null);
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return reply({ success: false, error: "A JSON request body is required." }, 400);
  }

  const tenantId = String(input.tenant_id ?? "").trim();
  const patientId = String(input.patient_id ?? "").trim();
  const action = String(input.action ?? "lookup").trim();
  if (!isUuid(tenantId) || !isUuid(patientId)) {
    return reply({ success: false, error: "Valid tenant_id and patient_id are required." }, 400);
  }
  if (!["lookup", "confirm_match"].includes(action)) {
    return reply({ success: false, error: "Unsupported action. Use lookup or confirm_match." }, 400);
  }

  const admin = createClient(supabaseUrl, serviceKey);
  const { data: membership, error: membershipError } = await admin
    .from("tenant_members")
    .select("tenant_id,user_id,role,status")
    .eq("tenant_id", tenantId)
    .eq("user_id", auth.user.id)
    .eq("status", "active")
    .maybeSingle();

  if (membershipError) return reply({ success: false, stage: "authorization", error: "Could not verify tenant membership." }, 500);
  if (!membership || membership.tenant_id !== tenantId || membership.user_id !== auth.user.id || membership.status !== "active") {
    return reply({ success: false, stage: "authorization", error: "Active tenant membership required." }, 403);
  }
  if (!ALLOWED_ROLES.has(membership.role)) {
    return reply({ success: false, stage: "authorization", error: "Your tenant role cannot perform Patient identity lookup." }, 403);
  }

  const audit = async (outcome: string, metadata: Record<string, unknown>, entityId: string | null = patientId) => {
    const { error } = await admin.from("audit_logs").insert({
      tenant_id: tenantId,
      actor_user_id: auth.user.id,
      action: action === "lookup" ? "satusehat.patient_mpi_lookup" : "satusehat.patient_mpi_match_confirmed",
      entity_type: "patient",
      entity_id: entityId,
      outcome,
      metadata: { environment: "sandbox", ...metadata }
    });
    if (error) throw new Error("Audit persistence failed.");
  };

  try {
    const { data: patient, error: patientError } = await admin
      .from("patients")
      .select("id,tenant_id,organization_id,active")
      .eq("id", patientId)
      .eq("tenant_id", tenantId)
      .maybeSingle();
    if (patientError) return reply({ success: false, stage: "patient_scope", error: "Could not load the tenant Patient." }, 500);
    if (!patient || !patient.active) return reply({ success: false, stage: "patient_scope", error: "Active Patient record not found in this tenant." }, 404);
    if (!patient.organization_id) return reply({ success: false, stage: "facility", error: "Patient must be associated with a facility Organization before MPI lookup." }, 409);

    const { data: nikRows, error: nikError } = await admin
      .from("patient_identifiers")
      .select("id,value")
      .eq("tenant_id", tenantId)
      .eq("patient_id", patientId)
      .eq("system", NIK_SYSTEM);
    if (nikError) return reply({ success: false, stage: "patient_identifier", error: "Could not load the Patient NIK identifier." }, 500);
    if (!nikRows || nikRows.length !== 1) {
      await audit("blocked", { reason: nikRows?.length ? "multiple_nik_identifiers" : "nik_identifier_missing" });
      return reply({
        success: false,
        stage: "patient_identifier",
        outcome: nikRows?.length ? "manual_review" : "nik_required",
        error: nikRows?.length ? "Multiple NIK identifiers exist for this Patient. Resolve them before MPI lookup." : "A mapped NIK identifier is required before MPI lookup."
      }, 409);
    }

    const nik = String(nikRows[0].value ?? "").trim();
    if (!/^\d{16}$/.test(nik)) {
      await audit("blocked", { reason: "nik_format_invalid" });
      return reply({ success: false, stage: "patient_identifier", outcome: "invalid_nik", error: "The stored NIK must contain exactly 16 digits." }, 422);
    }

    const { data: connections, error: connectionError } = await admin
      .from("satusehat_connections")
      .select("id,organization_id,client_id_reference,client_secret_reference,connection_status,environment")
      .eq("tenant_id", tenantId)
      .eq("organization_id", patient.organization_id)
      .eq("environment", "sandbox");
    if (connectionError) return reply({ success: false, stage: "configuration", error: "Could not load the facility Sandbox connection." }, 500);
    if (!connections || connections.length !== 1) {
      await audit("blocked", { reason: "sandbox_connection_not_unique" });
      return reply({ success: false, stage: "configuration", error: "Exactly one Sandbox connection for the Patient facility is required." }, 409);
    }
    const connection = connections[0];
    if (connection.connection_status !== "tested") {
      await audit("blocked", { reason: "sandbox_connection_not_tested", connection_id: connection.id });
      return reply({ success: false, stage: "configuration", error: "Sandbox connection must pass connectivity preflight before MPI lookup." }, 409);
    }

    const { data: organization, error: organizationError } = await admin
      .from("organizations")
      .select("id,tenant_id,satusehat_organization_id,active")
      .eq("id", connection.organization_id)
      .eq("tenant_id", tenantId)
      .maybeSingle();
    if (organizationError || !organization?.active || !organization.satusehat_organization_id) {
      await audit("blocked", { reason: "facility_organization_not_configured", connection_id: connection.id });
      return reply({ success: false, stage: "facility", error: "Active facility Organization with SATUSEHAT Organization ID is required." }, 409);
    }

    const clientIdReference = String(connection.client_id_reference ?? "");
    const clientSecretReference = String(connection.client_secret_reference ?? "");
    const clientId = clientIdReference ? Deno.env.get(clientIdReference) : undefined;
    const clientSecret = clientSecretReference ? Deno.env.get(clientSecretReference) : undefined;
    if (!clientId || !clientSecret) {
      await audit("blocked", { reason: "sandbox_credentials_not_configured", connection_id: connection.id });
      return reply({ success: false, stage: "credentials", error: "Sandbox credential references are not configured in Edge Function Secrets." }, 409);
    }

    await audit("pending", { operation: action, connection_id: connection.id });
    const token = await getSandboxToken(clientId, clientSecret);
    const result = await searchPatientByNik(nik, token);

    if (action === "lookup") {
      if (result.count === 0 || result.ihsNumbers.length === 0) {
        await audit("success", { match_count: 0, outcome: "not_found", connection_id: connection.id });
        return reply({ success: true, action, outcome: "not_found", match_count: 0, ihs_number: null, can_start_create_review: true });
      }
      if (result.count !== 1 || result.ihsNumbers.length !== 1) {
        await audit("manual_review", { match_count: result.count, distinct_ihs_count: result.ihsNumbers.length, connection_id: connection.id });
        return reply({ success: true, action, outcome: "manual_review", match_count: result.count, ihs_number: null, can_confirm_match: false });
      }
      await audit("match_found", { match_count: 1, connection_id: connection.id });
      return reply({ success: true, action, outcome: "match_found", match_count: 1, ihs_number: result.ihsNumbers[0], can_confirm_match: true });
    }

    const selectedIhs = String(input.ihs_number ?? "").trim();
    if (!/^[A-Za-z0-9]{1,64}$/.test(selectedIhs)) {
      await audit("blocked", { reason: "selected_ihs_format_invalid", connection_id: connection.id });
      return reply({ success: false, stage: "confirmation", error: "A valid SATUSEHAT IHS Number is required." }, 400);
    }
    if (result.count !== 1 || result.ihsNumbers.length !== 1 || result.ihsNumbers[0] !== selectedIhs) {
      await audit("blocked", { reason: "confirmation_does_not_match_current_mpi_result", connection_id: connection.id });
      return reply({ success: false, stage: "confirmation", error: "The selected IHS Number is not the unique current MPI result. Run lookup again and review the result." }, 409);
    }

    const { data: existing, error: existingError } = await admin
      .from("patient_identifiers")
      .select("id,patient_id,verification_status")
      .eq("tenant_id", tenantId)
      .eq("system", IHS_SYSTEM)
      .eq("value", selectedIhs)
      .maybeSingle();
    if (existingError) return reply({ success: false, stage: "identifier_link", error: "Could not check existing IHS linkage." }, 500);
    if (existing && existing.patient_id !== patientId) {
      await audit("blocked", { reason: "ihs_already_linked_to_another_local_patient", connection_id: connection.id });
      return reply({ success: false, stage: "identity_conflict", error: "This IHS Number is already linked to another local Patient. Manual identity resolution is required." }, 409);
    }

    await audit("confirmation_pending", { connection_id: connection.id, confirmation_method: "fresh_mpi_lookup_and_explicit_user_confirmation" });

    if (existing) {
      const { error: updateError } = await admin.from("patient_identifiers")
        .update({ verification_status: "verified", assigner: "SATUSEHAT MPI" })
        .eq("id", existing.id).eq("tenant_id", tenantId).eq("patient_id", patientId);
      if (updateError) return reply({ success: false, stage: "identifier_link", error: "Could not persist the human-confirmed IHS link." }, 500);
    } else {
      const { error: insertError } = await admin.from("patient_identifiers").insert({
        tenant_id: tenantId,
        patient_id: patientId,
        system: IHS_SYSTEM,
        value: selectedIhs,
        identifier_type: "IHS",
        assigner: "SATUSEHAT MPI",
        is_primary: false,
        verification_status: "verified"
      });
      if (insertError) {
        await audit("failure", { reason: "ihs_identifier_insert_failed", connection_id: connection.id });
        return reply({ success: false, stage: "identifier_link", error: "Could not persist the human-confirmed IHS link." }, 409);
      }
    }

    await audit("success", { connection_id: connection.id, confirmation_method: "fresh_mpi_lookup_and_explicit_user_confirmation", ihs_linked: true });
    return reply({ success: true, action, outcome: "linked", ihs_number: selectedIhs, patient_id: patientId, verification_status: "verified" });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Sandbox MPI lookup failed.";
    // Do not log or return request identifiers, NIK, access tokens, or raw provider payloads.
    try { await audit("failure", { reason: "sandbox_mpi_operation_failed", safe_error: message.slice(0, 160) }); } catch { /* fail closed below */ }
    return reply({ success: false, stage: "sandbox_mpi", error: message.includes("Audit persistence failed") ? message : "Sandbox MPI operation failed. Check connection configuration and function logs." }, 502);
  }
});
