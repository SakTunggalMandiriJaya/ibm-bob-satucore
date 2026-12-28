import {
  ACTIONS,
  NIK_IDENTIFIER_SYSTEM,
  canRunAction,
  isActiveMembershipForTenant,
  isPermittedIdentifierSystem,
  redactSensitiveText,
  summarizePatientResponse
} from "./policy.mjs";

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertEquals(actual, expected, message) {
  assert(JSON.stringify(actual) === JSON.stringify(expected), `${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

Deno.test("only the documented SATUSEHAT NIK identifier system is permitted", () => {
  assert(isPermittedIdentifierSystem(NIK_IDENTIFIER_SYSTEM), "NIK system should be accepted");
  assert(!isPermittedIdentifierSystem("https://fhir.kemkes.go.id/id/ihs"), "arbitrary suffix must be rejected");
  assert(!isPermittedIdentifierSystem("https://example.org/id/nik"), "foreign system must be rejected");
  assert(!isPermittedIdentifierSystem(""), "empty system must be rejected");
});

Deno.test("OAuth credential fields and bearer tokens are redacted", () => {
  const source = 'client_id: "client-123", client_secret=secret-456 access_token: token-789 refresh_token: refresh-abc Authorization: Bearer header-token';
  const redacted = redactSensitiveText(source, ["client-123", "secret-456"]);
  for (const secret of ["client-123", "secret-456", "token-789", "refresh-abc", "header-token"]) {
    assert(!redacted.includes(secret), `secret leaked: ${secret}`);
  }
  assert(redacted.includes("[redacted]"), "redaction marker should be present");
});

Deno.test("configured secrets are redacted in raw and URL-encoded forms", () => {
  const secret = "client secret/value";
  const encoded = encodeURIComponent(secret);
  const redacted = redactSensitiveText(`raw=${secret}; encoded=${encoded}; bearer Bearer opaque-token`, [secret]);
  assert(!redacted.includes(secret), "raw configured secret leaked");
  assert(!redacted.includes(encoded), "encoded configured secret leaked");
  assert(!redacted.includes("opaque-token"), "bearer token leaked");
});

Deno.test("FHIR Bundle summary handles populated and empty Bundles", () => {
  assertEquals(summarizePatientResponse({ resourceType: "Bundle", total: 2, entry: [{}, {}] }), {
    resource_type: "Bundle", result_count: 2
  }, "populated Bundle summary");
  assertEquals(summarizePatientResponse({ resourceType: "Bundle", entry: [] }), {
    resource_type: "Bundle", result_count: 0
  }, "empty Bundle summary");
});

Deno.test("FHIR OperationOutcome summary preserves only safe issue code and severity", () => {
  const summary = summarizePatientResponse({
    resourceType: "OperationOutcome",
    issue: [
      { severity: "error", code: "invalid", diagnostics: "NIK 1234567890123456 Bearer very-secret" },
      { severity: "warning", code: "business-rule", diagnostics: "private details" }
    ]
  });
  assertEquals(summary, {
    resource_type: "OperationOutcome",
    issue_count: 2,
    issues: [
      { severity: "error", code: "invalid", diagnostics_omitted: true },
      { severity: "warning", code: "business-rule", diagnostics_omitted: true }
    ]
  }, "OperationOutcome summary");
  assert(!JSON.stringify(summary).includes("1234567890123456"), "NIK leaked");
  assert(!JSON.stringify(summary).includes("very-secret"), "token leaked");
});

Deno.test("malformed OperationOutcome issue arrays are handled safely", () => {
  assertEquals(summarizePatientResponse({ resourceType: "OperationOutcome", issue: null }), {
    resource_type: "OperationOutcome", issue_count: 0, issues: []
  }, "missing issues");
  assertEquals(summarizePatientResponse({ resourceType: "OperationOutcome", issue: "bad" }), {
    resource_type: "OperationOutcome", issue_count: 0, issues: []
  }, "malformed issues");
  assertEquals(summarizePatientResponse(null), { resource_type: null }, "null response");
  assertEquals(summarizePatientResponse("bad"), { resource_type: null }, "non-object response");
});

Deno.test("tenant membership and role checks reject unauthorized access", () => {
  const active = { tenant_id: "tenant-a", user_id: "user-a", status: "active", role: "clinician" };
  assert(isActiveMembershipForTenant(active, "tenant-a", "user-a"), "active matching membership should pass");
  assert(!isActiveMembershipForTenant(active, "tenant-b", "user-a"), "cross-tenant membership should fail");
  assert(!isActiveMembershipForTenant({ ...active, status: "disabled" }, "tenant-a", "user-a"), "disabled membership should fail");
  assert(canRunAction("clinician", ACTIONS.PATIENT_SEARCH_BY_IDENTIFIER), "clinician should be allowed to search");
  assert(!canRunAction("auditor", ACTIONS.PATIENT_SEARCH_BY_IDENTIFIER), "auditor must not search");
  assert(!canRunAction("clinic_user", ACTIONS.PATIENT_GET), "clinic_user must not retrieve Patient");
});
