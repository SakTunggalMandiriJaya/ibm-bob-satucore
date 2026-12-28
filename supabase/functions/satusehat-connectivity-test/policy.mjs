export const ACTIONS = Object.freeze({
  PREFLIGHT: "preflight",
  PATIENT_SEARCH_BY_IDENTIFIER: "patient_search_by_identifier",
  PATIENT_GET: "patient_get",
  PATIENT_CREATE: "patient_create",
  PATIENT_UPDATE: "patient_update"
});

const ROLE_ACTIONS = Object.freeze({
  [ACTIONS.PREFLIGHT]: new Set(["tenant_admin", "clinic_admin", "data_manager"]),
  [ACTIONS.PATIENT_SEARCH_BY_IDENTIFIER]: new Set(["tenant_admin", "clinic_admin", "data_manager", "clinician", "reviewer"]),
  [ACTIONS.PATIENT_GET]: new Set(["tenant_admin", "clinic_admin", "data_manager", "clinician", "reviewer"]),
  [ACTIONS.PATIENT_CREATE]: new Set(["tenant_admin", "clinic_admin", "data_manager", "submitter"]),
  [ACTIONS.PATIENT_UPDATE]: new Set(["tenant_admin", "clinic_admin", "data_manager", "submitter"])
});

export const NIK_IDENTIFIER_SYSTEM = "https://fhir.kemkes.go.id/id/nik";

export function isActiveMembershipForTenant(membership, tenantId, userId) {
  return membership?.status === "active" && membership.tenant_id === tenantId && membership.user_id === userId;
}

export function canRunAction(role, action) {
  return ROLE_ACTIONS[action]?.has(role) ?? false;
}

export function isKnownAction(action) {
  return Object.values(ACTIONS).includes(action);
}

export function isPermittedIdentifierSystem(system) {
  return system === NIK_IDENTIFIER_SYSTEM;
}

// Redacts credential-like fields and bearer tokens from provider text before
// any diagnostic text is logged or returned. Explicit configured secrets are
// replaced first, including common URL/form encodings.
export function redactSensitiveText(value, secrets = []) {
  let text = String(value ?? "").slice(0, 500);
  for (const secretValue of secrets) {
    const secret = String(secretValue ?? "");
    if (!secret) continue;
    for (const candidate of new Set([secret, encodeURIComponent(secret), new URLSearchParams({ value: secret }).toString().slice(6)])) {
      if (candidate) text = text.split(candidate).join("[redacted]");
    }
  }
  return text
    .replace(/Bearer\s+[^\s"'<>;,}]+/gi, "Bearer [redacted]")
    .replace(/(client_secret|client_id|access_token|refresh_token|authorization)(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,"'&;}]+)/gi, "$1$2[redacted]");
}

const SAFE_ISSUE_SEVERITIES = new Set(["fatal", "error", "warning", "information"]);

export function summarizePatientResponse(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { resource_type: null };
  }
  if (body.resourceType === "OperationOutcome") {
    const sourceIssues = Array.isArray(body.issue) ? body.issue : [];
    return {
      resource_type: "OperationOutcome",
      issue_count: sourceIssues.length,
      issues: sourceIssues.slice(0, 10).map((issue) => ({
        severity: SAFE_ISSUE_SEVERITIES.has(issue?.severity) ? issue.severity : null,
        code: typeof issue?.code === "string" && /^[a-z0-9-]{1,64}$/i.test(issue.code) ? issue.code : null,
        diagnostics_omitted: typeof issue?.diagnostics === "string" && issue.diagnostics.length > 0
      }))
    };
  }
  if (body.resourceType === "Bundle") {
    return {
      resource_type: "Bundle",
      result_count: typeof body.total === "number" && Number.isFinite(body.total)
        ? body.total
        : Array.isArray(body.entry) ? body.entry.length : 0
    };
  }
  return {
    resource_type: typeof body.resourceType === "string" ? body.resourceType : null,
    patient_found: body.resourceType === "Patient",
    active: typeof body.active === "boolean" ? body.active : null,
    identifier_count: Array.isArray(body.identifier) ? body.identifier.length : 0,
    name_present: Array.isArray(body.name) && body.name.length > 0,
    birth_date_present: typeof body.birthDate === "string",
    gender_present: typeof body.gender === "string"
  };
}
