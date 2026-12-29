import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  buildConfirmSuccessResponse,
  classifyMpiResult,
  isRpcTransportError,
  isSyntheticPlaceholderNik,
  isVerifiedNikRow,
  NIK_SYSTEM,
  persistAuditRepairMarker,
  safeCandidateResults,
} from "./policy.ts";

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
  status,
  headers: { ...CORS, "Cache-Control": "no-store", Pragma: "no-cache" },
});
const isUuid = (value: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);

class MpiError extends Error {
  constructor(readonly category: string, readonly httpStatus?: number) { super(category); }
}

async function sha256Hex(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

async function signBridgeAssertion(claims: Record<string, string | number>) {
  const secret = Deno.env.get("SATUSEHAT_MPI_BRIDGE_ASSERTION_SECRET") ?? Deno.env.get("SATUSEHAT_BRIDGE_ASSERTION_SECRET") ?? "";
  if (new TextEncoder().encode(secret).length < 32) throw new MpiError("bridge_assertion_secret_invalid");
  const header = base64Url(new TextEncoder().encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const payload = base64Url(new TextEncoder().encode(JSON.stringify(claims)));
  const message = `${header}.${payload}`;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message)));
  return `${message}.${base64Url(signature)}`;
}

function getOfficialName(value: unknown): string | null {
  if (!Array.isArray(value)) return null;
  const rows = value.filter((item: any) => item && typeof item === "object");
  const official = rows.filter((item: any) => item.use === "official");
  const selected = official.length ? official : rows;
  const names = [...new Set(selected.map((item: any) => typeof item.text === "string" ? item.text.trim().replace(/\s+/g, " ") : "").filter(Boolean))];
  return names.length === 1 ? names[0] : null;
}

async function callMpiBridge(args: {
  tenantId: string;
  userId: string;
  role: string;
  localOrganizationId: string;
  satusehatOrganizationId: string;
  patientId: string;
  operation: "mpi_lookup" | "patient_get";
  nik?: string;
  ihsNumber?: string;
  identity?: { name: string; birth_date: string; gender: string };
  clientId: string;
  clientSecret: string;
  authToken: string;
}) {
  const endpoint = Deno.env.get("SATUSEHAT_AWS_MPI_LOOKUP_URL") ?? "";
  let url: URL;
  try { url = new URL(endpoint); } catch { throw new MpiError("aws_mpi_bridge_url_invalid"); }
  if (url.protocol !== "https:" || url.hostname !== BRIDGE_HOST || url.pathname !== "/mpi-lookup" || url.search || url.hash) {
    throw new MpiError("aws_mpi_bridge_url_invalid");
  }
  const now = Math.floor(Date.now() / 1000);
  const assertionClaims: Record<string, string | number> = {
    iss: "satucore-mpi-lookup",
    aud: "satucore-mpi-lookup-bridge",
    purpose: args.operation,
    sub: args.userId,
    tenant_id: args.tenantId,
    role: args.role,
    organization_id: args.localOrganizationId,
    satusehat_organization_id: args.satusehatOrganizationId,
    patient_id: args.patientId,
    credential_fingerprint: await sha256Hex(`${args.clientId}:${args.clientSecret}`),
    jti: crypto.randomUUID(),
    iat: now,
    exp: now + 60,
  };
  if (args.operation === "mpi_lookup") {
    if (!args.nik || !args.identity) throw new MpiError("mpi_lookup_context_missing");
    assertionClaims.nik_hash = await sha256Hex(args.nik);
    assertionClaims.identity_hash = await sha256Hex(JSON.stringify(args.identity));
  } else {
    if (!args.ihsNumber) throw new MpiError("patient_get_context_missing");
    assertionClaims.ihs_hash = await sha256Hex(args.ihsNumber);
  }
  const assertion = await signBridgeAssertion(assertionClaims);
  let response: Response;
  try {
    response = await fetch(url.toString(), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${args.authToken}`,
        "X-Satucore-Tenant-Id": args.tenantId,
        "X-Satucore-Local-Organization-Id": args.localOrganizationId,
        "X-Satucore-Organization-Id": args.satusehatOrganizationId,
        "X-Satucore-Bridge-Assertion": assertion,
      },
      body: JSON.stringify(args.operation === "mpi_lookup"
        ? { operation: "mpi_lookup", patient_id: args.patientId, nik: args.nik }
        : { operation: "patient_get", patient_id: args.patientId, ihs_number: args.ihsNumber }),
      redirect: "error",
      signal: AbortSignal.timeout(25000),
    });
  } catch {
    throw new MpiError("aws_mpi_bridge_transport_unknown");
  }
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new MpiError("aws_mpi_bridge_http_error", response.status);
  if (args.operation === "mpi_lookup") {
    if (!body || body.success !== true || !Number.isInteger(body.match_count) || !Array.isArray(body.ihs_numbers)) {
      throw new MpiError("aws_mpi_bridge_invalid_response", response.status);
    }
    return { matchCount: body.match_count as number, ihsNumbers: body.ihs_numbers as unknown[] };
  }
  if (!body || body.success !== true || !["match_found", "not_found", "manual_review"].includes(body.outcome) ||
      !Number.isInteger(body.match_count) || (body.patient !== null && typeof body.patient !== "object")) {
    throw new MpiError("aws_patient_get_bridge_invalid_response", response.status);
  }
  return { outcome: body.outcome as string, matchCount: body.match_count as number, patient: body.patient ?? null };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return reply({ success: false, error: "POST required." }, 405);

  const url = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !anonKey || !serviceKey) return reply({ success: false, stage: "configuration", error: "Supabase runtime configuration is incomplete." }, 500);

  const authorization = req.headers.get("Authorization") ?? "";
  if (!authorization.startsWith("Bearer ")) return reply({ success: false, error: "Authentication required." }, 401);
  const userClient = createClient(url, anonKey, { global: { headers: { Authorization: authorization } } });
  const { data: auth, error: authError } = await userClient.auth.getUser();
  if (authError || !auth.user) return reply({ success: false, error: "Invalid user session." }, 401);

  const input = await req.json().catch(() => null);
  if (!input || typeof input !== "object" || Array.isArray(input)) return reply({ success: false, error: "A JSON request body is required." }, 400);
  const tenantId = String(input.tenant_id ?? "").trim();
  const patientId = String(input.patient_id ?? "").trim();
  const action = String(input.action ?? "lookup").trim();
  if (!isUuid(tenantId) || !isUuid(patientId)) return reply({ success: false, error: "Valid tenant_id and patient_id are required." }, 400);
  if (action !== "lookup" && action !== "confirm_match" && action !== "patient_get") return reply({ success: false, error: "Unsupported MPI action." }, 400);

  const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: member, error: memberError } = await admin.from("tenant_members")
    .select("tenant_id,user_id,role,status")
    .eq("tenant_id", tenantId).eq("user_id", auth.user.id).eq("status", "active").maybeSingle();
  if (memberError) return reply({ success: false, stage: "authorization", error: "Could not verify tenant membership." }, 500);
  if (!member || !ALLOWED_ROLES.has(member.role)) return reply({ success: false, stage: "authorization", error: "Active authorized tenant membership is required." }, 403);

  const audit = async (event: string, outcome: "success" | "failure" | "blocked" | "pending", metadata: Record<string, unknown> = {}) => {
    const { error } = await admin.from("audit_logs").insert({
      tenant_id: tenantId,
      actor_user_id: auth.user.id,
      action: action === "lookup" ? "satusehat.patient_mpi_lookup" : action === "confirm_match" ? "satusehat.patient_mpi_match_confirmed" : "satusehat.patient_ihs_verified",
      entity_type: "patient",
      entity_id: patientId,
      outcome,
      metadata: { environment: "sandbox", event, ...metadata },
    });
    if (error) throw new MpiError("audit_persistence_failed");
  };

  let stage = "patient_scope";
  const diagnosticId = crypto.randomUUID();
  try {
    const { data: patient, error: patientError } = await admin.from("patients")
      .select("id,tenant_id,organization_id,active,name,birth_date,administrative_gender")
      .eq("id", patientId).eq("tenant_id", tenantId).maybeSingle();
    if (patientError) throw new MpiError("patient_read_failed");
    if (!patient || !patient.active || !patient.organization_id) return reply({ success: false, stage, error: "Active Patient with a facility Organization was not found in this tenant." }, 404);

    if (action === "patient_get") {
      stage = "patient_ihs";
      const ihsNumber = String(input.ihs_number ?? "").trim();
      if (!/^P[0-9]{11}$/.test(ihsNumber)) return reply({ success: false, stage, error: "A valid SATUSEHAT IHS number is required." }, 400);
      const { data: existingIhs, error: ihsError } = await admin.from("patient_identifiers")
        .select("id").eq("tenant_id", tenantId).eq("patient_id", patientId)
        .eq("system", "https://fhir.kemkes.go.id/id/patient-ihs-number").eq("value", ihsNumber).maybeSingle();
      if (ihsError) throw new MpiError("patient_ihs_read_failed");
      if (!existingIhs) {
        await audit("patient_ihs_not_linked_locally", "blocked", { reason: "requested_ihs_is_not_the_patient_canonical_identifier" });
        return reply({ success: false, stage, outcome: "manual_review", error: "The requested IHS is not the canonical IHS identifier currently linked to this Patient." }, 409);
      }

      stage = "facility_connection";
      const { data: connections, error: connectionError } = await admin.from("satusehat_connections")
        .select("id,organization_id,client_id_reference,client_secret_reference,connection_status,environment")
        .eq("tenant_id", tenantId).eq("organization_id", patient.organization_id).eq("environment", "sandbox");
      if (connectionError) throw new MpiError("sandbox_connection_read_failed");
      if (!connections || connections.length !== 1 || connections[0].connection_status !== "tested") {
        await audit("sandbox_connection_unavailable", "blocked", { reason: "exactly_one_tested_sandbox_connection_required" });
        return reply({ success: false, stage, error: "Exactly one tested Sandbox connection for this Patient facility is required." }, 409);
      }
      const connection = connections[0];

      stage = "facility_scope";
      const { data: organization, error: organizationError } = await admin.from("organizations")
        .select("id,tenant_id,satusehat_organization_id,active")
        .eq("id", patient.organization_id).eq("tenant_id", tenantId).maybeSingle();
      if (organizationError || !organization?.active || !organization.satusehat_organization_id) {
        await audit("facility_not_configured", "blocked", { connection_id: connection.id });
        return reply({ success: false, stage, error: "Active facility with a SATUSEHAT Organization ID is required." }, 409);
      }

      stage = "credential_resolution";
      const clientId = connection.client_id_reference ? Deno.env.get(connection.client_id_reference) : undefined;
      const clientSecret = connection.client_secret_reference ? Deno.env.get(connection.client_secret_reference) : undefined;
      if (!clientId || !clientSecret) {
        await audit("sandbox_credentials_missing", "blocked", { connection_id: connection.id });
        return reply({ success: false, stage, error: "Sandbox credential references are not configured in Edge Function Secrets." }, 409);
      }

      stage = "patient_get_bridge";
      const result = await callMpiBridge({
        tenantId, userId: auth.user.id, role: member.role,
        localOrganizationId: patient.organization_id,
        satusehatOrganizationId: organization.satusehat_organization_id,
        patientId, operation: "patient_get", ihsNumber,
        clientId, clientSecret, authToken: authorization.slice(7),
      }) as { outcome: string; matchCount: number; patient: Record<string, unknown> | null };
      const remote = result.patient;
      const localName = getOfficialName(patient.name);
      const localBirthDate = typeof patient.birth_date === "string" ? patient.birth_date : null;
      const localGender = typeof patient.administrative_gender === "string" ? patient.administrative_gender.trim().toLowerCase() : null;
      const remoteNames = Array.isArray(remote?.name) ? remote.name.filter((x): x is string => typeof x === "string") : [];
      const remoteName = remoteNames.length === 1 ? remoteNames[0].trim().replace(/\s+/g, " ") : null;
      const remoteBirthDate = typeof remote?.birthDate === "string" ? remote.birthDate : null;
      const remoteGender = typeof remote?.gender === "string" ? remote.gender.toLowerCase() : null;
      const insufficient = !localName || !localBirthDate || !localGender || !remoteName || !remoteBirthDate || !remoteGender;
      const mismatch = !insufficient && (
        localName!.toLocaleLowerCase() !== remoteName!.toLocaleLowerCase() ||
        localBirthDate !== remoteBirthDate || localGender !== remoteGender
      );
      const outcome = result.outcome !== "match_found" ? result.outcome : insufficient ? "insufficient_data" : mismatch ? "mismatch" : "match_confirmed";
      await audit("patient_ihs_verification_completed", outcome === "match_confirmed" ? "success" : "pending", {
        connection_id: connection.id, ihs_sha256: await sha256Hex(ihsNumber),
        outcome, provider_match_count: result.matchCount,
      });
      return reply({
        success: true, action, outcome, match_count: result.matchCount,
        comparison: {
          name: localName && remoteName ? (localName.toLocaleLowerCase() === remoteName.toLocaleLowerCase() ? "match" : "mismatch") : "insufficient_data",
          birth_date: localBirthDate && remoteBirthDate ? (localBirthDate === remoteBirthDate ? "match" : "mismatch") : "insufficient_data",
          gender: localGender && remoteGender ? (localGender === remoteGender ? "match" : "mismatch") : "insufficient_data",
        },
        patient: remote ? { id: remote.id ?? null, active: remote.active ?? null, last_updated: remote.lastUpdated ?? null } : null,
      });
    }

    stage = "patient_nik";
    const { data: nikRows, error: nikError } = await admin.from("patient_identifiers")
      .select("id,value,verification_status")
      .eq("tenant_id", tenantId).eq("patient_id", patientId).eq("system", NIK_SYSTEM);
    if (nikError) throw new MpiError("patient_nik_read_failed");
    if (!nikRows || nikRows.length !== 1 || !isVerifiedNikRow(nikRows[0])) {
      await audit("official_nik_not_unique_and_verified", "blocked", { reason: "official_nik_not_unique_or_unverified" });
      return reply({ success: false, stage, error: "Exactly one verified official 16-digit NIK is required before MPI lookup." }, 409);
    }
    const nik = nikRows[0].value;
    if (isSyntheticPlaceholderNik(nik)) {
      await audit("synthetic_placeholder_nik_rejected", "blocked", { reason: "nik_is_a_synthetic_placeholder" });
      return reply({ success: false, stage, error: "The patient NIK is a synthetic placeholder and cannot be submitted to SATUSEHAT MPI." }, 409);
    }
    const nikHash = await sha256Hex(nik);

    stage = "patient_demographics";
    const name = getOfficialName(patient.name);
    const birthDate = typeof patient.birth_date === "string" ? patient.birth_date : "";
    const gender = typeof patient.administrative_gender === "string" ? patient.administrative_gender.trim().toLowerCase() : "";
    if (!name || !/^\d{4}-\d{2}-\d{2}$/.test(birthDate) || Number.isNaN(Date.parse(birthDate)) || new Date(birthDate).toISOString().slice(0, 10) !== birthDate || !["male", "female", "other"].includes(gender)) {
      await audit("patient_demographics_incomplete", "blocked", { reason: "name_birth_date_or_gender_missing_or_invalid" });
      return reply({ success: false, stage, error: "Patient name, valid birth date and FHIR administrative gender are required for MPI lookup." }, 409);
    }

    stage = "facility_connection";
    const { data: connections, error: connectionError } = await admin.from("satusehat_connections")
      .select("id,organization_id,client_id_reference,client_secret_reference,connection_status,environment")
      .eq("tenant_id", tenantId).eq("organization_id", patient.organization_id).eq("environment", "sandbox");
    if (connectionError) throw new MpiError("sandbox_connection_read_failed");
    if (!connections || connections.length !== 1 || connections[0].connection_status !== "tested") {
      await audit("sandbox_connection_unavailable", "blocked", { reason: "exactly_one_tested_sandbox_connection_required" });
      return reply({ success: false, stage, error: "Exactly one tested Sandbox connection for this Patient facility is required." }, 409);
    }
    const connection = connections[0];

    stage = "facility_scope";
    const { data: organization, error: organizationError } = await admin.from("organizations")
      .select("id,tenant_id,satusehat_organization_id,active")
      .eq("id", patient.organization_id).eq("tenant_id", tenantId).maybeSingle();
    if (organizationError || !organization?.active || !organization.satusehat_organization_id) {
      await audit("facility_not_configured", "blocked", { connection_id: connection.id });
      return reply({ success: false, stage, error: "Active facility with a SATUSEHAT Organization ID is required." }, 409);
    }

    stage = "credential_resolution";
    const clientId = connection.client_id_reference ? Deno.env.get(connection.client_id_reference) : undefined;
    const clientSecret = connection.client_secret_reference ? Deno.env.get(connection.client_secret_reference) : undefined;
    if (!clientId || !clientSecret) {
      await audit("sandbox_credentials_missing", "blocked", { connection_id: connection.id });
      return reply({ success: false, stage, error: "Sandbox credential references are not configured in Edge Function Secrets." }, 409);
    }

    stage = "mpi_bridge";
    const result = await callMpiBridge({
      tenantId,
      userId: auth.user.id,
      role: member.role,
      localOrganizationId: patient.organization_id,
      satusehatOrganizationId: organization.satusehat_organization_id,
      patientId,
      operation: "mpi_lookup",
      nik,
      identity: { name, birth_date: birthDate, gender },
      clientId,
      clientSecret,
      authToken: authorization.slice(7),
    }) as { matchCount: number; ihsNumbers: unknown[] };

    if (action === "lookup") {
      const decision = classifyMpiResult(result.matchCount, result.ihsNumbers);
      const lookupId = crypto.randomUUID();
      const candidateResults = safeCandidateResults({
        outcome: decision.outcome,
        matchCount: decision.matchCount,
        ihsNumbers: result.ihsNumbers as string[],
        nikSha256: nikHash,
        lookupId,
      });

      // Insert as pending first. Patient-submit cannot consume pending evidence.
      stage = "mpi_evidence_insert";
      const { data: pending, error: insertError } = await admin.from("patient_identity_matches").insert({
        tenant_id: tenantId,
        patient_id: patientId,
        matching_service: "satusehat_mpi",
        request_reference: lookupId,
        match_status: "pending",
        matched_ihs_number: null,
        candidate_results: candidateResults,
      }).select("id").single();
      if (insertError || !pending?.id) throw new MpiError("mpi_evidence_insert_failed");

      // Audit must succeed before the final decision status is made consumable.
      stage = "mpi_audit";
      await audit("mpi_lookup_decision_recorded", "success", {
        lookup_id: lookupId,
        mpi_match_status: decision.matchStatus,
        outcome: decision.outcome,
        match_count: decision.matchCount,
        nik_sha256: nikHash,
        connection_id: connection.id,
      });

      stage = "mpi_evidence_finalize";
      const { data: finalized, error: finalizeError } = await admin.from("patient_identity_matches")
        .update({ match_status: decision.matchStatus })
        .eq("id", pending.id).eq("tenant_id", tenantId).eq("patient_id", patientId)
        .eq("matching_service", "satusehat_mpi").eq("match_status", "pending")
        .select("id").maybeSingle();
      if (finalizeError || !finalized?.id) throw new MpiError("mpi_evidence_finalize_failed");

      return reply({
        success: true,
        action,
        outcome: decision.outcome,
        match_count: decision.matchCount,
        ihs_number: decision.ihsNumber,
        can_confirm_match: decision.canConfirm,
        lookup_id: lookupId,
      });
    }

    // Confirmation always rechecks MPI. Only a single current result can be confirmed.
    stage = "confirmation_recheck";
    const selectedIhs = String(input.ihs_number ?? "").trim();
    if (!/^[A-Za-z0-9]{1,64}$/.test(selectedIhs) || result.matchCount !== 1 ||
        result.ihsNumbers.length !== 1 || result.ihsNumbers[0] !== selectedIhs) {
      await audit("confirmation_result_mismatch", "blocked", { reason: "selected_ihs_not_unique_current_mpi_result", connection_id: connection.id });
      return reply({ success: false, stage, error: "The selected IHS is not the unique current MPI result. Run lookup again and review the result." }, 409);
    }

    // Insert the confirmation evidence row BEFORE invoking the IHS confirmation RPC.
    // If evidence creation fails, do not proceed — an un-evidenced confirmation must not occur.
    stage = "mpi_evidence_confirm_insert";
    const confirmLookupId = crypto.randomUUID();
    const confirmCandidateResults = safeCandidateResults({
      outcome: "match_found",
      matchCount: result.matchCount,
      ihsNumbers: result.ihsNumbers as string[],
      nikSha256: nikHash,
      lookupId: confirmLookupId,
    });
    const { data: confirmEvidence, error: confirmEvidenceError } = await admin.from("patient_identity_matches").insert({
      tenant_id: tenantId,
      patient_id: patientId,
      matching_service: "satusehat_mpi",
      request_reference: confirmLookupId,
      // Insert as pending so Patient-submit cannot consume it before confirmation commits.
      match_status: "pending",
      matched_ihs_number: null,
      candidate_results: confirmCandidateResults,
    }).select("id").single();
    if (confirmEvidenceError || !confirmEvidence?.id) {
      // Evidence creation failed: do NOT proceed with IHS confirmation.
      await audit("confirmation_evidence_insert_failed", "failure", {
        reason: "mpi_confirmation_evidence_could_not_be_created",
        connection_id: connection.id,
      });
      throw new MpiError("mpi_evidence_confirm_insert_failed");
    }
    const confirmEvidenceId = confirmEvidence.id;

    const persistConfirmationAuditRepairMarker = (reason: string) => persistAuditRepairMarker({
      evidenceId: confirmEvidenceId,
      tenantId,
      reason,
      callRpc: async (evidenceId, repairTenantId, repairReason) => {
        const { data, error } = await admin.rpc("mark_satusehat_mpi_audit_repair", {
          p_evidence_id: evidenceId,
          p_tenant_id: repairTenantId,
          p_repair_reason: repairReason,
        });
        return { data, error };
      },
    });

    stage = "human_confirmation_rpc";
    // Three-path classification for RPC outcomes:
    //
    // Path 1 — Thrown exception (try/catch fires):
    //   The PostgREST/fetch layer threw before we got an HTTP response.
    //   The database transaction outcome is UNKNOWN. Do not report confirmed failure.
    //   Reconcile against the canonical patient_identifiers row.
    //
    // Path 2 — Returned error object that is transport/network-class:
    //   PostgREST returned an error object but the error is at the connection/
    //   network layer (PGRST000, failed fetch, network, connection or timeout errors).
    //   Treat the same as Path 1 — reconcile, do not report confirmed failure.
    //
    // Path 3 — Returned error object that is a confirmed business/database rejection:
    //   PostgREST returned a 4xx error with a business/constraint/permission code,
    //   or the RPC returned { success: false } with no error. The database processed
    //   the request and explicitly declined it. Report 409 confirmed failure.
    //
    // Path 4 — Success:
    //   rpcData.success === true. Finalize evidence row; audit.

    type PostgRestError = { code?: string; message?: string; details?: string; hint?: string };
    // isRpcTransportError is imported from policy.ts and unit-tested there.

    /** Reconcile against the canonical patient IHS identifier.
     *  Returns the reconciliation outcome and updates the exact evidence row. */
    async function reconcileRpcOutcome(errorContext: string): Promise<Response> {
      // Best-effort: mark evidence for reconciliation before the identifier query.
      try {
        await admin.from("patient_identity_matches")
          .update({
            match_status: "human_review",
            candidate_results: { ...confirmCandidateResults, rpc_outcome: "transport_unknown", reason: errorContext },
          })
          .eq("id", confirmEvidenceId).eq("tenant_id", tenantId).eq("patient_id", patientId);
      } catch { /* best-effort */ }

      // Query the canonical IHS identifier. If this query itself fails, we cannot
      // establish the outcome and must return reconciliation-required.
      let ihsCheck: { id: string; value: string } | null = null;
      let ihsQueryFailed = false;
      try {
        const { data, error: qErr } = await admin.from("patient_identifiers")
          .select("id,value")
          .eq("tenant_id", tenantId).eq("patient_id", patientId)
          .in("system", ["https://fhir.kemkes.go.id/id/patient-ihs-number", "https://fhir.kemkes.go.id/id/ihs-number"])
          .eq("value", selectedIhs).maybeSingle();
        if (qErr) ihsQueryFailed = true;
        else ihsCheck = data;
      } catch { ihsQueryFailed = true; }

      if (ihsQueryFailed) {
        // Cannot establish outcome — must reconcile manually.
        try {
          await audit("confirmation_rpc_outcome_unknown", "pending", {
            reason: "reconciliation_query_failed",
            connection_id: connection.id,
            confirm_evidence_id: confirmEvidenceId,
          });
        } catch { /* non-fatal */ }
        return reply({
          success: false,
          stage,
          outcome: "unknown",
          confirm_evidence_id: confirmEvidenceId,
          error: "The confirmation RPC outcome is unknown and the reconciliation query also failed. Manual reconciliation is required. Do not retry automatically.",
        }, 202);
      }

      if (ihsCheck?.id) {
        // IHS link is confirmed present. Finalize the exact captured evidence row.
        const { data: finalizedReconcile, error: finalizeReconcileErr } = await admin.from("patient_identity_matches")
          .update({
            match_status: "matched",
            matched_ihs_number: selectedIhs,
            candidate_results: { ...confirmCandidateResults, rpc_outcome: "reconciled_confirmed" },
          })
          .eq("id", confirmEvidenceId).eq("tenant_id", tenantId).eq("patient_id", patientId)
          .select("id").maybeSingle();
        // Compute evidence finalization outcome and report it accurately.
        const evidenceFinalized = !finalizeReconcileErr && !!finalizedReconcile?.id;
        // If finalization failed, attempt a repair marker on the exact row and check the result.
        let reconcileRepairMarkerPersisted = false;
        if (!evidenceFinalized) {
          try {
            const { data: repairMark, error: repairMarkErr } = await admin.from("patient_identity_matches")
              .update({ candidate_results: { ...confirmCandidateResults, rpc_outcome: "reconciled_confirmed", evidence_finalize_failed: true, evidence_repair_required: true } })
              .eq("id", confirmEvidenceId).eq("tenant_id", tenantId)
              .select("id").maybeSingle();
            reconcileRepairMarkerPersisted = !repairMarkErr && !!repairMark?.id;
          } catch { /* best-effort */ }
        }
        // Audit insertion: audit() throws on failure; accurate result captured via try/catch.
        let auditRecordedReconcile = false;
        let auditRepairRequiredReconcile = false;
        let auditRepairMarkerPersistedReconcile = false;
        try {
          await audit("human_mpi_match_confirmed", "success", {
            connection_id: connection.id,
            ihs_hash: await sha256Hex(selectedIhs),
            confirm_evidence_id: confirmEvidenceId,
            reconciliation_note: errorContext,
            evidence_finalized: evidenceFinalized,
          });
          auditRecordedReconcile = true;
        } catch { /* audit failure is non-fatal after confirmed IHS link */ }
        // If audit failed, attempt a repair marker on the exact evidence row.
        if (!auditRecordedReconcile) {
          auditRepairRequiredReconcile = true;
          try {
            auditRepairMarkerPersistedReconcile = await persistConfirmationAuditRepairMarker(
              "human_mpi_match_confirmed_audit_insert_failed_reconcile",
            );
          } catch { /* best-effort */ }
        }
        return reply(buildConfirmSuccessResponse({
          action,
          patientId,
          ihs_number: selectedIhs,
          confirmEvidenceId,
          evidenceFinalized,
          repairMarkerPersisted: reconcileRepairMarkerPersisted,
          auditRecorded: auditRecordedReconcile,
          auditRepairRequired: auditRepairRequiredReconcile,
          auditRepairMarkerPersisted: auditRepairMarkerPersistedReconcile,
          reconciliation_note: "rpc_transport_failure_resolved",
        }));
      }

      // IHS link not confirmed — outcome is genuinely unknown. Do not report success or failure.
      try {
        await audit("confirmation_rpc_outcome_unknown", "pending", {
          reason: "rpc_transport_failure_ihs_not_found",
          connection_id: connection.id,
          confirm_evidence_id: confirmEvidenceId,
        });
      } catch { /* non-fatal */ }
      return reply({
        success: false,
        stage,
        outcome: "unknown",
        confirm_evidence_id: confirmEvidenceId,
        error: "The confirmation RPC transport failed and the IHS link cannot be verified. Do not retry automatically; check the patient IHS identifier and reconcile before retrying.",
      }, 202);
    }

    let rpcData: { success: boolean } | null = null;
    let rpcError: PostgRestError | null = null;
    try {
      const { data, error } = await admin.rpc("confirm_satusehat_patient_ihs", {
        p_tenant_id: tenantId,
        p_patient_id: patientId,
        p_organization_id: patient.organization_id,
        p_connection_id: connection.id,
        p_ihs_number: selectedIhs,
        p_actor_user_id: auth.user.id,
      });
      rpcData = data;
      rpcError = error as PostgRestError | null;
    } catch {
      // Path 1: thrown exception — transport failure.
      return reconcileRpcOutcome("rpc_thrown_transport_exception");
    }

    // Path 2: returned error object — classify as transport vs confirmed rejection.
    if (rpcError) {
      if (isRpcTransportError(rpcError)) {
        // Transport-class error returned as an object — same reconciliation path.
        return reconcileRpcOutcome(`rpc_returned_transport_error:${rpcError.code ?? "unknown"}`);
      }
      // Path 3: confirmed business/database rejection.
      try {
        await admin.from("patient_identity_matches")
          .update({ match_status: "human_review", candidate_results: { ...confirmCandidateResults, confirmation_failed: true, reason: "atomic_ihs_link_rpc_rejected", rpc_error_code: rpcError.code ?? null } })
          .eq("id", confirmEvidenceId).eq("tenant_id", tenantId).eq("patient_id", patientId);
      } catch { /* non-fatal */ }
      await audit("confirmation_persistence_failed", "failure", {
        reason: "atomic_ihs_link_rpc_rejected",
        rpc_error_code: rpcError.code ?? null,
        connection_id: connection.id,
        confirm_evidence_id: confirmEvidenceId,
      });
      return reply({ success: false, stage, error: "The confirmed IHS could not be saved atomically. No success is reported." }, 409);
    }

    // Path 3 variant: RPC returned { success: false } with no error object.
    if (!rpcData?.success) {
      try {
        await admin.from("patient_identity_matches")
          .update({ match_status: "human_review", candidate_results: { ...confirmCandidateResults, confirmation_failed: true, reason: "rpc_returned_success_false" } })
          .eq("id", confirmEvidenceId).eq("tenant_id", tenantId).eq("patient_id", patientId);
      } catch { /* non-fatal */ }
      await audit("confirmation_persistence_failed", "failure", {
        reason: "rpc_returned_success_false",
        connection_id: connection.id,
        confirm_evidence_id: confirmEvidenceId,
      });
      return reply({ success: false, stage, error: "The confirmed IHS could not be saved atomically. No success is reported." }, 409);
    }

    // Path 4: Confirmed RPC success. Finalize the exact captured evidence row.
    // Update only the exact row ID captured before the RPC — never any arbitrary latest row.
    stage = "mpi_evidence_confirm_finalize";
    const { data: finalizedConfirm, error: finalizeConfirmError } = await admin.from("patient_identity_matches")
      .update({ match_status: "matched", matched_ihs_number: selectedIhs })
      .eq("id", confirmEvidenceId).eq("tenant_id", tenantId).eq("patient_id", patientId)
      .eq("matching_service", "satusehat_mpi").eq("match_status", "pending")
      .select("id").maybeSingle();
    const evidenceFinalized4 = !finalizeConfirmError && !!finalizedConfirm?.id;
    // Evidence finalize failure is non-fatal (IHS link is committed); mark the row for repair.
    let repairMarkerPersisted4 = false;
    if (!evidenceFinalized4) {
      // Best-effort repair marker; IHS link is confirmed and must not be repeated.
      try {
        const { data: repairMark, error: repairMarkErr } = await admin.from("patient_identity_matches")
          .update({ candidate_results: { ...confirmCandidateResults, evidence_finalize_failed: true, evidence_repair_required: true } })
          .eq("id", confirmEvidenceId).eq("tenant_id", tenantId)
          .select("id").maybeSingle();
        repairMarkerPersisted4 = !repairMarkErr && !!repairMark?.id;
      } catch { /* best-effort */ }
    }

    // Audit the confirmed IHS link. An audit failure must never be reported as a failed link.
    // audit() throws MpiError on failure; we catch that to record the accurate outcome.
    let auditRecorded4 = false;
    let auditRepairRequired4 = false;
    let auditRepairMarkerPersisted4 = false;
    try {
      await audit("human_mpi_match_confirmed", "success", {
        connection_id: connection.id,
        ihs_hash: await sha256Hex(selectedIhs),
        confirm_evidence_id: confirmEvidenceId,
        evidence_finalized: evidenceFinalized4,
      });
      // Reaching here means audit insertion succeeded.
      auditRecorded4 = true;
    } catch { /* audit failure is non-fatal — IHS link is committed */ }

    if (!auditRecorded4) {
      // Audit failed but the IHS link is committed. Mark the exact evidence row for reconciliation.
      auditRepairRequired4 = true;
      try {
        auditRepairMarkerPersisted4 = await persistConfirmationAuditRepairMarker(
          "human_mpi_match_confirmed_audit_insert_failed",
        );
      } catch { /* link remains committed */ }
    }

    return reply(buildConfirmSuccessResponse({
      action,
      patientId,
      ihs_number: selectedIhs,
      confirmEvidenceId,
      evidenceFinalized: evidenceFinalized4,
      repairMarkerPersisted: repairMarkerPersisted4,
      auditRecorded: auditRecorded4,
      auditRepairRequired: auditRepairRequired4,
      auditRepairMarkerPersisted: auditRepairMarkerPersisted4,
    }), auditRepairRequired4 ? 200 : 200);
  } catch (error) {
    const category = error instanceof MpiError ? error.category : "provider_or_database_error";
    const providerHttpStatus = error instanceof MpiError ? error.httpStatus : undefined;
    console.error(JSON.stringify({ event: "satusehat_mpi_failure", diagnostic_id: diagnosticId, stage, category, ...(providerHttpStatus ? { provider_http_status: providerHttpStatus } : {}) }));
    try { await audit("sandbox_mpi_failed", "failure", { reason: category, diagnostic_id: diagnosticId, stage, ...(providerHttpStatus ? { provider_http_status: providerHttpStatus } : {}) }); } catch { /* no success response */ }
    return reply({ success: false, stage, category, diagnostic_id: diagnosticId, error: "Sandbox MPI operation failed. No successful lookup decision was recorded. Use the diagnostic ID to correlate sanitized server logs." }, 502);
  }
});
