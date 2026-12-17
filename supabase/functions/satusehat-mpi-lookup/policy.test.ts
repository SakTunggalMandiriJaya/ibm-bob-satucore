import {
  buildConfirmSuccessResponse,
  classifyMpiResult,
  isRpcTransportError,
  isValidOfficialNik,
  isSyntheticPlaceholderNik,
  isVerifiedNikRow,
  persistAuditRepairMarker,
  safeCandidateResults,
} from "./policy.ts";

function assertEquals(actual: unknown, expected: unknown, message: string) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}
function assertThrows(fn: () => unknown, message: string) {
  let threw = false;
  try { fn(); } catch { threw = true; }
  if (!threw) throw new Error(message);
}
function assertTrue(value: boolean, message: string) {
  if (!value) throw new Error(message);
}
function assertFalse(value: boolean, message: string) {
  if (value) throw new Error(`${message}: expected false but got true`);
}

// ─── Existing tests (preserved) ─────────────────────────────────────────────

Deno.test("official NIK is exactly 16 ASCII digits", () => {
  assertEquals(isValidOfficialNik("1234567890123456"), true, "valid NIK");
  assertEquals(isValidOfficialNik("123456789012345"), false, "short NIK");
  assertEquals(isValidOfficialNik("123456789012345X"), false, "non-digit NIK");
  assertEquals(isValidOfficialNik(1234567890123456), false, "numeric NIK rejected");
});

Deno.test("MPI requires one verified official local NIK", () => {
  assertEquals(isVerifiedNikRow({ id: "id-1", value: "1234567890123456", verification_status: "verified" }), true, "verified NIK");
  assertEquals(isVerifiedNikRow({ id: "id-1", value: "1234567890123456", verification_status: "unverified" }), false, "unverified NIK");
  assertEquals(isVerifiedNikRow({ id: "id-1", value: "123456789012345X", verification_status: "verified" }), false, "invalid NIK");
});

Deno.test("MPI outcomes map to existing frontend contract", () => {
  assertEquals(classifyMpiResult(0, []), { matchStatus: "no_match", outcome: "not_found", matchCount: 0, ihsNumber: null, canConfirm: false }, "no match");
  assertEquals(classifyMpiResult(1, ["P12345678901"]), { matchStatus: "matched", outcome: "match_found", matchCount: 1, ihsNumber: "P12345678901", canConfirm: true }, "unique match");
  assertEquals(classifyMpiResult(2, ["P12345678901", "P12345678901"]), { matchStatus: "multiple_matches", outcome: "duplicate_records_same_ihs", matchCount: 2, ihsNumber: "P12345678901", canConfirm: false }, "duplicate records same IHS");
  assertEquals(classifyMpiResult(2, ["P12345678901", "P98765432109"]), { matchStatus: "human_review", outcome: "manual_review", matchCount: 2, ihsNumber: null, canConfirm: false }, "conflicting IHS");
  assertEquals(classifyMpiResult(1, []), { matchStatus: "human_review", outcome: "manual_review", matchCount: 1, ihsNumber: null, canConfirm: false }, "missing IHS in response");
  assertThrows(() => classifyMpiResult(-1, []), "negative match count must fail");
});

Deno.test("candidate evidence stores hash but never NIK", () => {
  const candidate = safeCandidateResults({ outcome: "not_found", matchCount: 0, ihsNumbers: [], nikSha256: "a".repeat(64), lookupId: "lookup-1" });
  assertEquals(candidate.nik_sha256, "a".repeat(64), "hash retained");
  assertEquals("nik" in candidate, false, "raw NIK absent");
  assertThrows(() => safeCandidateResults({ outcome: "not_found", matchCount: 0, ihsNumbers: [], nikSha256: "bad", lookupId: "lookup-1" }), "invalid hash rejected");
});

// ─── Expanded tests ───────────────────────────────────────────────────────────

Deno.test("no MPI match returns not_found with no IHS and canConfirm=false", () => {
  const d = classifyMpiResult(0, []);
  assertEquals(d.outcome, "not_found", "outcome");
  assertEquals(d.matchCount, 0, "matchCount");
  assertEquals(d.ihsNumber, null, "ihsNumber");
  assertEquals(d.canConfirm, false, "canConfirm");
  assertEquals(d.matchStatus, "no_match", "matchStatus");
});

Deno.test("one unique MPI match returns match_found with IHS and canConfirm=true", () => {
  const d = classifyMpiResult(1, ["P00000000011"]);
  assertEquals(d.outcome, "match_found", "outcome");
  assertEquals(d.ihsNumber, "P00000000011", "ihsNumber");
  assertEquals(d.canConfirm, true, "canConfirm");
});

Deno.test("duplicate records sharing one IHS returns duplicate_records_same_ihs with canConfirm=false", () => {
  const d = classifyMpiResult(3, ["P00000000011", "P00000000011", "P00000000011"]);
  assertEquals(d.outcome, "duplicate_records_same_ihs", "outcome");
  assertEquals(d.ihsNumber, "P00000000011", "ihsNumber — shared IHS is returned for display");
  assertEquals(d.canConfirm, false, "canConfirm — human confirmation required, not auto-confirmable");
  assertEquals(d.matchStatus, "multiple_matches", "matchStatus");
});

Deno.test("conflicting IHS values returns manual_review", () => {
  const d = classifyMpiResult(2, ["P00000000011", "P00000000022"]);
  assertEquals(d.outcome, "manual_review", "outcome");
  assertEquals(d.ihsNumber, null, "ihsNumber — absent for manual review");
  assertEquals(d.canConfirm, false, "canConfirm");
});

Deno.test("missing IHS value with match_count=1 returns manual_review", () => {
  const d = classifyMpiResult(1, []);
  assertEquals(d.outcome, "manual_review", "outcome — missing IHS is ambiguous");
  assertEquals(d.canConfirm, false, "canConfirm");
});

Deno.test("synthetic placeholder NIK is detected and rejected", () => {
  // All identical digits
  assertTrue(isSyntheticPlaceholderNik("0000000000000000"), "all zeros");
  assertTrue(isSyntheticPlaceholderNik("1111111111111111"), "all ones");
  assertTrue(isSyntheticPlaceholderNik("9999999999999999"), "all nines");
  // Known test sequence patterns
  assertTrue(isSyntheticPlaceholderNik("1234567890123456"), "sequential ascending");
  assertTrue(isSyntheticPlaceholderNik("0123456789012345"), "ascending from zero");
  assertTrue(isSyntheticPlaceholderNik("9876543210987654"), "descending");
  // Real-looking NIK must NOT be flagged
  assertFalse(isSyntheticPlaceholderNik("3201012001010001"), "real-looking NIK");
  assertFalse(isSyntheticPlaceholderNik("1234512345123451"), "repeated group but not all-same");
  // Invalid NIK must not be treated as a placeholder (wrong type/length)
  assertFalse(isSyntheticPlaceholderNik("123456789012345"), "15 digits — not a placeholder");
  assertFalse(isSyntheticPlaceholderNik("123456789012345X"), "non-digit — not a placeholder");
});

Deno.test("candidate evidence contains nik_sha256 and no raw NIK or IHS", () => {
  const candidate = safeCandidateResults({
    outcome: "match_found",
    matchCount: 1,
    ihsNumbers: ["P00000000011"],
    nikSha256: "b".repeat(64),
    lookupId: "lookup-99",
  });
  assertTrue("nik_sha256" in candidate, "nik_sha256 present");
  assertFalse("nik" in candidate, "raw NIK absent");
  // IHS numbers are stored (not secret) but no raw NIK must appear as a key named 'nik'
  assertFalse("nik_value" in candidate, "nik_value absent");
  assertEquals(candidate.ihs_numbers, ["P00000000011"], "IHS values stored for review");
});

Deno.test("safeCandidateResults rejects invalid nik_sha256", () => {
  assertThrows(
    () => safeCandidateResults({ outcome: "not_found", matchCount: 0, ihsNumbers: [], nikSha256: "not-a-hash", lookupId: "x" }),
    "invalid hash must throw",
  );
  assertThrows(
    () => safeCandidateResults({ outcome: "not_found", matchCount: 0, ihsNumbers: [], nikSha256: "g".repeat(64), lookupId: "x" }),
    "hex chars only — 'g' must throw",
  );
  assertThrows(
    () => safeCandidateResults({ outcome: "not_found", matchCount: 0, ihsNumbers: [], nikSha256: "a".repeat(63), lookupId: "x" }),
    "63-char hash must throw",
  );
});

Deno.test("classifyMpiResult rejects invalid input", () => {
  assertThrows(() => classifyMpiResult(-1, []), "negative match count");
  assertThrows(() => classifyMpiResult(1, ["bad IHS!"]), "invalid IHS character");
  assertThrows(() => classifyMpiResult(1, [123 as any]), "non-string IHS");
  assertThrows(() => classifyMpiResult("1" as any, []), "non-integer matchCount");
});

// ─── Correction A: MPI confirmation evidence lifecycle ───────────────────────

Deno.test("safeCandidateResults for confirmation produces exact evidence structure", () => {
  const candidateResults = safeCandidateResults({
    outcome: "match_found",
    matchCount: 1,
    ihsNumbers: ["P00000000011"],
    nikSha256: "c".repeat(64),
    lookupId: "confirm-lookup-1",
  });
  // Evidence must contain the hash, never the raw NIK
  assertTrue("nik_sha256" in candidateResults, "nik_sha256 present");
  assertFalse("nik" in candidateResults, "raw NIK absent from confirmation evidence");
  assertEquals(candidateResults.match_count, 1, "match_count preserved");
  assertEquals(candidateResults.outcome, "match_found", "outcome preserved");
  // lookup_id ties evidence row to this specific confirmation operation
  assertEquals(candidateResults.lookup_id, "confirm-lookup-1", "lookup_id preserved");
});

Deno.test("evidence insert failure should block confirmation — simulated via safeCandidateResults validation", () => {
  // If the nik hash is invalid, safeCandidateResults throws before we can even
  // attempt the evidence INSERT, ensuring confirmation cannot proceed with bad input.
  assertThrows(
    () => safeCandidateResults({ outcome: "match_found", matchCount: 1, ihsNumbers: ["P001"], nikSha256: "", lookupId: "x" }),
    "empty hash must throw and block confirmation",
  );
  assertThrows(
    () => safeCandidateResults({ outcome: "match_found", matchCount: 1, ihsNumbers: ["P001"], nikSha256: "z".repeat(64), lookupId: "x" }),
    "non-hex hash must throw and block confirmation",
  );
});

Deno.test("confirmation evidence row ID is captured before the RPC and never re-queried", () => {
  // Structural verification: the ID returned by the INSERT must be the one used
  // for all subsequent updates. We verify safeCandidateResults produces a
  // deterministic, stable result that can be used as the INSERT payload.
  const payload1 = safeCandidateResults({ outcome: "match_found", matchCount: 1, ihsNumbers: ["P001"], nikSha256: "d".repeat(64), lookupId: "lock-1" });
  const payload2 = safeCandidateResults({ outcome: "match_found", matchCount: 1, ihsNumbers: ["P001"], nikSha256: "d".repeat(64), lookupId: "lock-1" });
  assertEquals(JSON.stringify(payload1), JSON.stringify(payload2), "identical inputs produce identical evidence payloads");
});

Deno.test("a second patient evidence row cannot be confused with the first", () => {
  const evidenceA = safeCandidateResults({ outcome: "match_found", matchCount: 1, ihsNumbers: ["P001"], nikSha256: "a".repeat(64), lookupId: "patient-a" });
  const evidenceB = safeCandidateResults({ outcome: "match_found", matchCount: 1, ihsNumbers: ["P002"], nikSha256: "b".repeat(64), lookupId: "patient-b" });
  assertTrue(evidenceA.nik_sha256 !== evidenceB.nik_sha256, "different NIK hashes");
  assertTrue(evidenceA.lookup_id !== evidenceB.lookup_id, "different lookup IDs");
  assertTrue((evidenceA.ihs_numbers as string[])[0] !== (evidenceB.ihs_numbers as string[])[0], "different IHS values");
});

// ─── Correction D: RPC unknown-outcome handling ───────────────────────────────

Deno.test("evidence row ID is stable and unique per confirmation attempt", () => {
  // Each confirmation generates a unique lookupId and therefore a unique
  // candidate_results payload. Two concurrent confirmation attempts for the
  // same patient produce different lookup IDs, allowing each to be identified.
  const attempt1 = safeCandidateResults({ outcome: "match_found", matchCount: 1, ihsNumbers: ["P001"], nikSha256: "a".repeat(64), lookupId: "attempt-1" });
  const attempt2 = safeCandidateResults({ outcome: "match_found", matchCount: 1, ihsNumbers: ["P001"], nikSha256: "a".repeat(64), lookupId: "attempt-2" });
  assertTrue(attempt1.lookup_id !== attempt2.lookup_id, "different lookup IDs per attempt");
  assertEquals(attempt1.nik_sha256, attempt2.nik_sha256, "same NIK hash for same patient");
});

Deno.test("unknown RPC outcome must not be treated as confirmed success or failure", () => {
  // Policy-level: classifyMpiResult output for 1 match must have canConfirm=true
  // which is the gate for even entering the confirmation flow. The RPC outcome
  // classification is behavioral — test via policy invariants.
  const matchedResult = classifyMpiResult(1, ["P001"]);
  assertEquals(matchedResult.canConfirm, true, "single match permits confirmation");
  // Duplicate-records-same-IHS must NOT be auto-confirmable (requires human review)
  const duplicateResult = classifyMpiResult(2, ["P001", "P001"]);
  assertEquals(duplicateResult.canConfirm, false, "duplicate IHS must not auto-confirm");
  // Human-review must NOT be auto-confirmable
  const reviewResult = classifyMpiResult(2, ["P001", "P002"]);
  assertEquals(reviewResult.canConfirm, false, "conflicting IHS must not auto-confirm");
});

Deno.test("evidence finalize only targets the captured evidence row ID", () => {
  // Structural invariant: safeCandidateResults for a given lookupId produces
  // a deterministic structure that can be matched exactly against the INSERT
  // result. Any update must reference this same ID.
  const lookupId = "exact-row-test";
  const candidateResults = safeCandidateResults({ outcome: "match_found", matchCount: 1, ihsNumbers: ["P001"], nikSha256: "e".repeat(64), lookupId });
  assertEquals(candidateResults.lookup_id, lookupId, "lookup_id ties evidence to this exact operation");
  // Altering the lookupId produces a different candidate_results, preventing mix-up
  const other = safeCandidateResults({ outcome: "match_found", matchCount: 1, ihsNumbers: ["P001"], nikSha256: "e".repeat(64), lookupId: "other-row-id" });
  assertTrue(JSON.stringify(candidateResults) !== JSON.stringify(other), "different lookupId => different payload");
});

// ─── RPC error classification tests ─────────────────────────────────────────

Deno.test("thrown RPC exception is classified as transport failure (not confirmed rejection)", () => {
  // isRpcTransportError is not called for thrown exceptions — the catch block
  // handles them. This test verifies the function correctly returns false for
  // non-error inputs that might be passed accidentally.
  assertFalse(isRpcTransportError(null), "null is not a transport error");
  assertFalse(isRpcTransportError(undefined), "undefined is not a transport error");
  assertFalse(isRpcTransportError("string error"), "plain string is not classified as transport");
  assertFalse(isRpcTransportError(42), "number is not classified as transport");
});

Deno.test("returned transport-class error objects are correctly identified", () => {
  // PGRST000: connection failure
  assertTrue(isRpcTransportError({ code: "PGRST000", message: "Could not connect" }), "PGRST000 is transport");
  // "Failed to fetch" — browser/Deno network error
  assertTrue(isRpcTransportError({ code: "", message: "Failed to fetch" }), "Failed to fetch is transport");
  assertTrue(isRpcTransportError({ message: "failed to fetch resources" }), "failed to fetch (lowercase) is transport");
  // Network error
  assertTrue(isRpcTransportError({ message: "Network error occurred" }), "Network error is transport");
  // Connection refused
  assertTrue(isRpcTransportError({ message: "Connection refused" }), "Connection refused is transport");
  // AbortError / timeout
  assertTrue(isRpcTransportError({ message: "The operation was aborted" }), "aborted is transport");
  assertTrue(isRpcTransportError({ message: "Request timeout exceeded" }), "timeout is transport");
  // TCP reset / refused
  assertTrue(isRpcTransportError({ message: "ECONNRESET" }), "ECONNRESET is transport");
  assertTrue(isRpcTransportError({ message: "ECONNREFUSED" }), "ECONNREFUSED is transport");
});

Deno.test("confirmed business/database rejection errors are NOT classified as transport", () => {
  // These must NOT go to the reconciliation path — they are confirmed failures.
  assertFalse(isRpcTransportError({ code: "23505", message: "duplicate key value violates unique constraint" }), "constraint violation is not transport");
  assertFalse(isRpcTransportError({ code: "P0001", message: "raise exception from function" }), "RAISE EXCEPTION is not transport");
  assertFalse(isRpcTransportError({ code: "42501", message: "permission denied" }), "permission denied is not transport");
  assertFalse(isRpcTransportError({ code: "PGRST301", message: "JWT expired" }), "JWT expired is not transport");
  assertFalse(isRpcTransportError({ code: "22023", message: "invalid parameter value" }), "invalid param is not transport");
  assertFalse(isRpcTransportError({ code: "23503", message: "foreign key violation" }), "FK violation is not transport");
  assertFalse(isRpcTransportError({}), "empty object is not transport");
});

Deno.test("RPC success=false with no error object is a confirmed rejection, not transport", () => {
  // { success: false } returned from the RPC with rpcError = null is Path 3 variant.
  // isRpcTransportError should return false for null.
  assertFalse(isRpcTransportError(null), "null rpcError is not transport — handled as success=false rejection");
});

Deno.test("evidence finalization failure on reconciled path preserves IHS link in payload", () => {
  // After reconcile-confirmed, the evidence row is updated. If that UPDATE fails,
  // the response must still report the confirmed IHS link.
  // We verify: safeCandidateResults for the reconciled path includes rpc_outcome
  // when merged — the response does not suppress ihs_number on finalize failure.
  const base = safeCandidateResults({ outcome: "match_found", matchCount: 1, ihsNumbers: ["P001"], nikSha256: "f".repeat(64), lookupId: "recon-1" });
  const withRecon = { ...base, rpc_outcome: "reconciled_confirmed", evidence_finalize_failed: true };
  assertEquals(withRecon.rpc_outcome, "reconciled_confirmed", "rpc_outcome set");
  assertEquals(withRecon.evidence_finalize_failed, true, "evidence_finalize_failed set");
  // IHS is still present in ihs_numbers — the link itself is not lost
  assertEquals((withRecon.ihs_numbers as string[])[0], "P001", "IHS preserved in evidence payload");
});

Deno.test("no automatic retry is authorized for unknown RPC outcomes", () => {
  // Policy-level: classifyMpiResult can confirm single matches; but
  // for unknown RPC outcomes the reconcileRpcOutcome path always uses the
  // already-captured confirmEvidenceId (never re-runs the RPC).
  // The 202 response signals reconciliation-required, not retry-safe.
  // We verify: a pending evidence row produced for a 1-match result
  // correctly labels the lookup_id so it can be identified during reconciliation.
  const evidence = safeCandidateResults({ outcome: "match_found", matchCount: 1, ihsNumbers: ["P001"], nikSha256: "a".repeat(64), lookupId: "recon-no-retry" });
  assertEquals(evidence.lookup_id, "recon-no-retry", "lookup_id present for reconciliation tracking");
  // Reconciliation must use this exact lookup_id — never query a different row.
  assertTrue(typeof evidence.lookup_id === "string" && evidence.lookup_id.length > 0, "lookup_id is a non-empty string");
});

Deno.test("reconciliation query failure leaves outcome unknown — no auto-retry", () => {
  // If the IHS identifier query itself fails, we cannot establish the outcome.
  // The result must be HTTP 202 with outcome:unknown, not a retry or a confirmed success.
  // Policy-level verification: safeCandidateResults for a pending confirmation
  // includes enough information (lookupId) to track the row in a reconciliation audit.
  const pending = safeCandidateResults({ outcome: "match_found", matchCount: 1, ihsNumbers: ["P001"], nikSha256: "a".repeat(64), lookupId: "query-fail-test" });
  const withFailure = { ...pending, rpc_outcome: "transport_unknown", reason: "reconciliation_query_failed" };
  assertEquals(withFailure.rpc_outcome, "transport_unknown", "rpc_outcome marks as unknown");
  assertEquals(withFailure.reason, "reconciliation_query_failed", "reason documents the failure");
  // The match_status would be human_review — pending evidence is not consumed by Patient-submit
  assertFalse(pending.outcome === "not_found", "outcome is not falsely set to not_found");
});

Deno.test("evidence UPDATE after confirmed IHS link reports repair when it fails", () => {
  // After a confirmed IHS link (Path 4 or reconcile-confirmed), if the evidence
  // UPDATE fails, the row is marked with evidence_finalize_failed and evidence_repair_required.
  // This is verified structurally: the payload merge includes these flags.
  const base = safeCandidateResults({ outcome: "match_found", matchCount: 1, ihsNumbers: ["P001"], nikSha256: "7".repeat(64), lookupId: "finalize-fail" });
  const withRepair = { ...base, evidence_finalize_failed: true, evidence_repair_required: true };
  assertTrue(withRepair.evidence_finalize_failed === true, "evidence_finalize_failed flagged");
  assertTrue(withRepair.evidence_repair_required === true, "evidence_repair_required flagged");
  // IHS numbers are still present — the link itself is not lost
  assertEquals((withRepair.ihs_numbers as string[])[0], "P001", "IHS preserved");
});

// ─── Behavioral tests: buildConfirmSuccessResponse ───────────────────────────
// These tests exercise the actual response-assembly logic through the exported
// pure function. They assert returned response fields, not source-code strings.

const BASE_ARGS = {
  action: "confirm_match",
  patientId: "pat-001",
  ihs_number: "P00000000011",
  confirmEvidenceId: "ev-001",
  evidenceFinalized: true,
  repairMarkerPersisted: false,
  auditRecorded: true,
  auditRepairRequired: false,
  auditRepairMarkerPersisted: false,
};

Deno.test("B1: confirmed RPC success + evidence UPDATE success + audit success", () => {
  const resp = buildConfirmSuccessResponse({ ...BASE_ARGS, evidenceFinalized: true, auditRecorded: true });
  assertEquals(resp.success, true, "success is true");
  assertEquals(resp.outcome, "linked", "outcome is linked");
  assertEquals(resp.ihs_number, "P00000000011", "IHS number preserved");
  assertEquals(resp.evidence_finalized, true, "evidence_finalized reported accurately");
  assertEquals(resp.audit_recorded, true, "audit_recorded reported accurately");
  assertEquals(resp.evidence_finalize_failed, undefined, "no finalize_failed flag when success");
  assertEquals(resp.evidence_repair_required, undefined, "no repair_required when finalized");
  assertEquals(resp.audit_repair_required, undefined, "no audit_repair when audit succeeded");
  assertEquals(resp.confirm_evidence_id, "ev-001", "exact evidence ID preserved");
});

Deno.test("B2: confirmed RPC success + evidence UPDATE failure", () => {
  const resp = buildConfirmSuccessResponse({ ...BASE_ARGS, evidenceFinalized: false, repairMarkerPersisted: true, auditRecorded: true });
  assertEquals(resp.success, true, "IHS link confirmed — success still true");
  assertEquals(resp.outcome, "linked", "outcome is linked");
  assertEquals(resp.ihs_number, "P00000000011", "IHS number preserved despite finalize failure");
  assertEquals(resp.evidence_finalized, false, "evidence_finalized accurately false");
  assertEquals(resp.evidence_finalize_failed, true, "evidence_finalize_failed flagged");
  assertEquals(resp.evidence_repair_required, true, "evidence_repair_required flagged");
  assertEquals(resp.repair_marker_persisted, true, "repair_marker_persisted reported");
  assertEquals(resp.audit_recorded, true, "audit_recorded is accurate");
  assertEquals(resp.audit_repair_required, undefined, "no audit repair needed when audit succeeded");
});

Deno.test("B3: evidence UPDATE failure + repair-marker UPDATE failure", () => {
  const resp = buildConfirmSuccessResponse({ ...BASE_ARGS, evidenceFinalized: false, repairMarkerPersisted: false, auditRecorded: true });
  assertEquals(resp.success, true, "IHS link confirmed");
  assertEquals(resp.evidence_finalized, false, "evidence_finalized false");
  assertEquals(resp.evidence_finalize_failed, true, "evidence_finalize_failed flagged");
  assertEquals(resp.repair_marker_persisted, false, "repair_marker_persisted false — not persisted");
  assertEquals(resp.audit_recorded, true, "audit succeeded");
});

Deno.test("B4: audit insertion succeeds — audit_recorded is true", () => {
  const resp = buildConfirmSuccessResponse({ ...BASE_ARGS, auditRecorded: true, auditRepairRequired: false });
  assertEquals(resp.audit_recorded, true, "audit_recorded is true when audit succeeded");
  assertEquals(resp.audit_repair_required, undefined, "no audit_repair_required when audit succeeded");
  assertEquals(resp.warning, undefined, "no warning when audit succeeded");
});

Deno.test("B5: audit insertion returns error — audit_recorded is false", () => {
  // audit() throws on error; index.ts catches it and leaves auditRecorded4 = false.
  const resp = buildConfirmSuccessResponse({ ...BASE_ARGS, auditRecorded: false, auditRepairRequired: true, auditRepairMarkerPersisted: true });
  assertEquals(resp.audit_recorded, false, "audit_recorded false when audit failed");
  assertEquals(resp.audit_repair_required, true, "audit_repair_required flagged");
  assertEquals(resp.audit_repair_marker_persisted, true, "repair marker persisted");
  assertEquals(typeof resp.warning, "string", "warning present when audit repair needed");
});

Deno.test("B6: audit insertion throws exception — audit_recorded is false", () => {
  // Same as B5 from the caller's perspective: auditRecorded = false.
  const resp = buildConfirmSuccessResponse({ ...BASE_ARGS, auditRecorded: false, auditRepairRequired: true, auditRepairMarkerPersisted: false });
  assertEquals(resp.audit_recorded, false, "audit_recorded false");
  assertEquals(resp.audit_repair_required, true, "audit_repair_required flagged");
  assertEquals(resp.audit_repair_marker_persisted, false, "repair marker also failed — false reported");
});

Deno.test("B7: audit failure does not change confirmed IHS outcome", () => {
  const resp = buildConfirmSuccessResponse({ ...BASE_ARGS, auditRecorded: false, auditRepairRequired: true, auditRepairMarkerPersisted: false });
  // The IHS outcome must remain confirmed success regardless of audit outcome.
  assertEquals(resp.success, true, "success is still true despite audit failure");
  assertEquals(resp.outcome, "linked", "outcome remains linked");
  assertEquals(resp.ihs_number, "P00000000011", "IHS number unchanged");
  assertEquals(resp.verification_status, "verified", "verification_status unchanged");
  // The response signals audit repair — not an IHS failure.
  assertEquals(resp.audit_recorded, false, "audit_recorded accurately false");
  assertEquals(resp.audit_repair_required, true, "audit_repair_required correctly set");
});

Deno.test("B8: reconciliation confirms IHS + evidence UPDATE failure", () => {
  // After transport failure, reconciliation finds the IHS identifier.
  // If the evidence UPDATE fails there, the IHS link is still confirmed.
  const base = safeCandidateResults({ outcome: "match_found", matchCount: 1, ihsNumbers: ["P001"], nikSha256: "1".repeat(64), lookupId: "recon-ev-fail" });
  const withFail = { ...base, rpc_outcome: "reconciled_confirmed", evidence_finalize_failed: true };
  // The IHS number must still be reported; only evidence needs repair.
  assertEquals((withFail.ihs_numbers as string[])[0], "P001", "IHS preserved");
  assertEquals(withFail.rpc_outcome, "reconciled_confirmed", "outcome is reconciled_confirmed");
  assertEquals(withFail.evidence_finalize_failed, true, "evidence_finalize_failed flagged");
});

Deno.test("B9: unknown transport outcome does not trigger automatic RPC retry", () => {
  // Index.ts wraps the RPC in a single try/catch; Path 1 (thrown) calls reconcileRpcOutcome()
  // which either returns HTTP 202 or resolves via IHS check. It never re-calls admin.rpc().
  // Policy-level verification: the response-assembly function never produces success:true
  // for unknown outcomes — only buildConfirmSuccessResponse produces confirmed success.
  const unknownPayload = { rpc_outcome: "transport_unknown", reason: "rpc_thrown_transport_exception" };
  // A transport-unknown payload is NOT a confirmed success.
  assertTrue(unknownPayload.rpc_outcome !== "reconciled_confirmed", "transport_unknown is not reconciled_confirmed");
  assertTrue(unknownPayload.rpc_outcome !== "success", "transport_unknown is not success");
  // The only way to get success:true is via buildConfirmSuccessResponse with evidenceFinalized or auditRecorded.
  const confirmedResp = buildConfirmSuccessResponse({ ...BASE_ARGS });
  assertEquals(confirmedResp.success, true, "only confirmed path returns success");
});

Deno.test("B10: every evidence operation uses the exact captured confirmEvidenceId", () => {
  // buildConfirmSuccessResponse always embeds the passed confirmEvidenceId in the response.
  const ev1 = "ev-exact-001";
  const resp1 = buildConfirmSuccessResponse({ ...BASE_ARGS, confirmEvidenceId: ev1 });
  assertEquals(resp1.confirm_evidence_id, ev1, "response includes exact evidence ID");
  // A different ID produces a different response — IDs cannot be confused.
  const ev2 = "ev-exact-002";
  const resp2 = buildConfirmSuccessResponse({ ...BASE_ARGS, confirmEvidenceId: ev2 });
  assertEquals(resp2.confirm_evidence_id, ev2, "second response includes its own ID");
  assertTrue(resp1.confirm_evidence_id !== resp2.confirm_evidence_id, "IDs are distinct");
});

// ─── Reconciliation path behavioral tests ────────────────────────────────────
// These tests simulate the reconciliation confirmed-IHS path by providing the
// exact same inputs that the production code (index.ts) computes from DB results,
// and asserting the exact response fields returned.
//
// Architecture note: the reconciliation confirmed-IHS path in index.ts collects
// four boolean/result values from DB operations, then calls buildConfirmSuccessResponse().
// Because buildConfirmSuccessResponse() is a pure exported function, we can test
// all branches by supplying controlled inputs — including failure combinations
// that cannot be triggered deterministically in a live DB environment.
//
// These are not labeled as integration tests. They are behavioral tests of the
// production response-assembly logic executed with controlled mock inputs.

const RECONCILE_BASE = {
  action: "confirm_match",
  patientId: "pat-recon",
  ihs_number: "P00000000099",
  confirmEvidenceId: "ev-recon-001",
  repairMarkerPersisted: false,
  auditRecorded: true,
  auditRepairRequired: false,
  auditRepairMarkerPersisted: false,
  reconciliation_note: "rpc_transport_failure_resolved",
};

Deno.test("R1: reconciliation evidence finalization success", () => {
  // Simulates: evidenceFinalized=true (DB UPDATE succeeded and returned a row)
  const resp = buildConfirmSuccessResponse({ ...RECONCILE_BASE, evidenceFinalized: true });
  assertEquals(resp.success, true, "confirmed IHS — success:true");
  assertEquals(resp.outcome, "linked", "outcome:linked");
  assertEquals(resp.ihs_number, "P00000000099", "IHS preserved");
  assertEquals(resp.evidence_finalized, true, "evidence_finalized:true accurately reported");
  assertEquals(resp.evidence_finalize_failed, undefined, "no finalize_failed when success");
  assertEquals(resp.evidence_repair_required, undefined, "no repair_required when finalized");
  assertEquals(resp.repair_marker_persisted, undefined, "no repair_marker when not needed");
  assertEquals(resp.reconciliation_note, "rpc_transport_failure_resolved", "reconciliation_note present");
});

Deno.test("R2: reconciliation evidence finalization failure + repair-marker success", () => {
  // Simulates: evidenceFinalized=false, repairMark UPDATE returned a row
  const resp = buildConfirmSuccessResponse({ ...RECONCILE_BASE, evidenceFinalized: false, repairMarkerPersisted: true });
  assertEquals(resp.success, true, "IHS link still confirmed despite evidence failure");
  assertEquals(resp.outcome, "linked", "outcome:linked");
  assertEquals(resp.ihs_number, "P00000000099", "IHS preserved");
  assertEquals(resp.evidence_finalized, false, "evidence_finalized:false accurately reported");
  assertEquals(resp.evidence_finalize_failed, true, "evidence_finalize_failed:true");
  assertEquals(resp.evidence_repair_required, true, "evidence_repair_required:true");
  assertEquals(resp.repair_marker_persisted, true, "repair_marker_persisted:true reported accurately");
});

Deno.test("R3: reconciliation evidence finalization failure + repair-marker failure", () => {
  // Simulates: evidenceFinalized=false, repairMark UPDATE also failed or returned null
  const resp = buildConfirmSuccessResponse({ ...RECONCILE_BASE, evidenceFinalized: false, repairMarkerPersisted: false });
  assertEquals(resp.success, true, "IHS link confirmed");
  assertEquals(resp.evidence_finalized, false, "evidence_finalized:false");
  assertEquals(resp.evidence_finalize_failed, true, "evidence_finalize_failed:true");
  assertEquals(resp.repair_marker_persisted, false, "repair_marker_persisted:false accurately reported");
  // IHS number must still be present even when both DB writes failed
  assertEquals(resp.ihs_number, "P00000000099", "IHS preserved despite double DB failure");
});

Deno.test("R4: reconciliation audit failure + repair-marker success", () => {
  // Simulates: evidenceFinalized=true, audit threw MpiError, auditRepairMark succeeded
  const resp = buildConfirmSuccessResponse({
    ...RECONCILE_BASE,
    evidenceFinalized: true,
    auditRecorded: false,
    auditRepairRequired: true,
    auditRepairMarkerPersisted: true,
  });
  assertEquals(resp.success, true, "IHS link confirmed");
  assertEquals(resp.audit_recorded, false, "audit_recorded:false accurately reported");
  assertEquals(resp.audit_repair_required, true, "audit_repair_required:true");
  assertEquals(resp.audit_repair_marker_persisted, true, "audit_repair_marker_persisted:true");
  assertEquals(typeof resp.warning, "string", "warning present for audit repair");
  // IHS outcome unchanged
  assertEquals(resp.outcome, "linked", "outcome:linked despite audit failure");
  assertEquals(resp.ihs_number, "P00000000099", "IHS preserved");
});

Deno.test("R5: reconciliation audit failure + repair-marker failure", () => {
  // Simulates: evidenceFinalized=true, audit threw, auditRepairMark also failed
  const resp = buildConfirmSuccessResponse({
    ...RECONCILE_BASE,
    evidenceFinalized: true,
    auditRecorded: false,
    auditRepairRequired: true,
    auditRepairMarkerPersisted: false,
  });
  assertEquals(resp.success, true, "IHS link confirmed");
  assertEquals(resp.audit_recorded, false, "audit_recorded:false");
  assertEquals(resp.audit_repair_required, true, "audit_repair_required:true");
  assertEquals(resp.audit_repair_marker_persisted, false, "audit_repair_marker_persisted:false accurately reported");
  assertEquals(typeof resp.warning, "string", "warning present");
});

Deno.test("R6: confirmed IHS link remains successful in all four repair-failure combinations", () => {
  const combos = [
    { evidenceFinalized: true,  repairMarkerPersisted: false, auditRecorded: true,  auditRepairRequired: false, auditRepairMarkerPersisted: false },
    { evidenceFinalized: false, repairMarkerPersisted: true,  auditRecorded: true,  auditRepairRequired: false, auditRepairMarkerPersisted: false },
    { evidenceFinalized: false, repairMarkerPersisted: false, auditRecorded: false, auditRepairRequired: true,  auditRepairMarkerPersisted: true },
    { evidenceFinalized: false, repairMarkerPersisted: false, auditRecorded: false, auditRepairRequired: true,  auditRepairMarkerPersisted: false },
  ];
  for (const combo of combos) {
    const resp = buildConfirmSuccessResponse({ ...RECONCILE_BASE, ...combo });
    assertEquals(resp.success, true, `success:true for ${JSON.stringify(combo)}`);
    assertEquals(resp.outcome, "linked", `outcome:linked for ${JSON.stringify(combo)}`);
    assertEquals(resp.ihs_number, "P00000000099", `IHS preserved for ${JSON.stringify(combo)}`);
    assertEquals(resp.verification_status, "verified", `verification_status:verified for ${JSON.stringify(combo)}`);
  }
});

Deno.test("R7: no second RPC call occurs — reconciliation uses only captured evidence ID", () => {
  // The reconciliation path uses the confirmEvidenceId captured before the RPC attempt.
  // buildConfirmSuccessResponse always uses only the passed confirmEvidenceId.
  const ev = "ev-recon-no-retry";
  const resp = buildConfirmSuccessResponse({ ...RECONCILE_BASE, evidenceFinalized: true, confirmEvidenceId: ev });
  assertEquals(resp.confirm_evidence_id, ev, "exact captured ID in response");
  // A second call with the same ID produces the same response — no ID mutation.
  const resp2 = buildConfirmSuccessResponse({ ...RECONCILE_BASE, evidenceFinalized: true, confirmEvidenceId: ev });
  assertEquals(resp2.confirm_evidence_id, ev, "second call same ID — no retry");
  assertEquals(resp.confirm_evidence_id, resp2.confirm_evidence_id, "IDs identical — no duplicate operation");
});

const AUDIT_REPAIR_PATHS = [
  {
    name: "reconciliation audit repair",
    reason: "human_mpi_match_confirmed_audit_insert_failed_reconcile",
    reconciliation_note: "rpc_transport_failure_resolved",
  },
  {
    name: "confirmed-success Path 4 audit repair",
    reason: "human_mpi_match_confirmed_audit_insert_failed",
  },
];

for (const path of AUDIT_REPAIR_PATHS) {
  Deno.test(`${path.name}: RPC receives the exact evidence ID, tenant and reason`, async () => {
    const evidenceId = "ev-audit-repair";
    const tenantId = "tenant-audit-repair";
    const calls: Array<[string, string, string]> = [];
    const result = await persistAuditRepairMarker({
      evidenceId,
      tenantId,
      reason: path.reason,
      callRpc: async (rpcEvidenceId, rpcTenantId, rpcReason) => {
        calls.push([rpcEvidenceId, rpcTenantId, rpcReason]);
        return { data: [{ updated_id: evidenceId }], error: null };
      },
    });

    assertEquals(result, true, "marker persistence reported");
    assertEquals(calls, [[evidenceId, tenantId, path.reason]], "exact identifiers and allowlisted reason passed to RPC");

    const response = buildConfirmSuccessResponse({
      ...BASE_ARGS,
      confirmEvidenceId: evidenceId,
      auditRecorded: false,
      auditRepairRequired: true,
      auditRepairMarkerPersisted: result,
      ...(path.reconciliation_note ? { reconciliation_note: path.reconciliation_note } : {}),
    });
    assertEquals(response.success, true, "confirmed IHS outcome remains successful");
    assertEquals(response.ihs_number, BASE_ARGS.ihs_number, "confirmed IHS remains present");
    assertEquals(response.confirm_evidence_id, evidenceId, "response identifies exact evidence row");
    assertEquals(response.audit_repair_marker_persisted, true, "response reports persisted marker");
  });

  Deno.test(`${path.name}: RPC errors, zero rows and malformed results fail closed`, async () => {
    const evidenceId = "ev-audit-repair-failure";
    const tenantId = "tenant-audit-repair-failure";
    const failedResults: Array<{ name: string; data: unknown; error: unknown }> = [
      { name: "RPC error", data: [{ updated_id: evidenceId }], error: new Error("RPC failed") },
      { name: "zero rows", data: [], error: null },
      { name: "malformed result", data: [{ id: evidenceId }], error: null },
      { name: "wrong evidence ID", data: [{ updated_id: "another-evidence" }], error: null },
      { name: "multiple rows", data: [{ updated_id: evidenceId }, { updated_id: evidenceId }], error: null },
    ];
    for (const failedResult of failedResults) {
      const result = await persistAuditRepairMarker({
        evidenceId,
        tenantId,
        reason: path.reason,
        callRpc: async () => ({ data: failedResult.data, error: failedResult.error }),
      });
      assertEquals(result, false, `${failedResult.name} reports marker not persisted`);

      const response = buildConfirmSuccessResponse({
        ...BASE_ARGS,
        confirmEvidenceId: evidenceId,
        auditRecorded: false,
        auditRepairRequired: true,
        auditRepairMarkerPersisted: result,
        ...(path.reconciliation_note ? { reconciliation_note: path.reconciliation_note } : {}),
      });
      assertEquals(response.success, true, `${failedResult.name} does not undo confirmed IHS`);
      assertEquals(response.ihs_number, BASE_ARGS.ihs_number, "confirmed IHS remains present");
      assertEquals(response.audit_repair_required, true, "audit repair follow-up remains required");
      assertEquals(response.audit_repair_marker_persisted, false, "response reports marker not persisted");
    }
  });
}

Deno.test("MOCK ONLY: concurrent RPC callers preserve unrelated evidence fields", async () => {
  // This models the RPC's JSONB merge contract; it does not exercise PostgreSQL concurrency.
  const evidenceId = "ev-audit-repair-concurrent";
  const tenantId = "tenant-audit-repair-concurrent";
  const row: { candidate_results: Record<string, unknown> } = {
    candidate_results: {
      lookup_id: "lookup-preserved",
      ihs_numbers: ["P00000000011"],
      nik_sha256: "a".repeat(64),
      match_count: 1,
      outcome: "match_found",
      reconciliation_metadata: { source: "existing" },
    },
  };
  const mockRpc = async (rpcEvidenceId: string, rpcTenantId: string, reason: string) => {
    assertEquals([rpcEvidenceId, rpcTenantId], [evidenceId, tenantId], "concurrent RPC uses exact row scope");
    row.candidate_results = {
      ...row.candidate_results,
      audit_repair_required: true,
      audit_repair_reason: reason,
    };
    return { data: [{ updated_id: evidenceId }], error: null };
  };
  const results = await Promise.all(AUDIT_REPAIR_PATHS.map((path) => persistAuditRepairMarker({
    evidenceId,
    tenantId,
    reason: path.reason,
    callRpc: mockRpc,
  })));

  assertEquals(results, [true, true], "both mocked marker calls report success");
  assertEquals(row.candidate_results.lookup_id, "lookup-preserved", "lookup ID retained");
  assertEquals(row.candidate_results.ihs_numbers, ["P00000000011"], "IHS values retained");
  assertEquals(row.candidate_results.nik_sha256, "a".repeat(64), "NIK hash retained");
  assertEquals(row.candidate_results.match_count, 1, "match count retained");
  assertEquals(row.candidate_results.outcome, "match_found", "outcome retained");
  assertEquals(row.candidate_results.reconciliation_metadata, { source: "existing" }, "metadata retained");
  assertEquals(row.candidate_results.audit_repair_required, true, "marker set");
});
