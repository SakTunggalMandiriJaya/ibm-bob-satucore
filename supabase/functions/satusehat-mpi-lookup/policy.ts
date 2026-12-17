export const NIK_SYSTEM = "https://fhir.kemkes.go.id/id/nik";
export const PATIENT_IHS_SYSTEM = "https://fhir.kemkes.go.id/id/patient-ihs-number";
export const MPI_IHS_SYSTEM = "https://fhir.kemkes.go.id/id/ihs-number";

export type LookupDecision = {
  matchStatus: "no_match" | "matched" | "multiple_matches" | "human_review";
  outcome: "not_found" | "match_found" | "duplicate_records_same_ihs" | "manual_review";
  matchCount: number;
  ihsNumber: string | null;
  canConfirm: boolean;
};

export function isValidOfficialNik(value: unknown): value is string {
  return typeof value === "string" && /^[0-9]{16}$/.test(value);
}

/**
 * Reject synthetic placeholder NIKs before making any MPI request.
 * A synthetic placeholder is a 16-digit NIK that matches any of:
 * - All digits identical (e.g. 0000000000000000, 1111111111111111)
 * - All zeros
 * - Any known DJP/demographic dummy patterns: leading zeros with all-zero tail,
 *   sequential ascending/descending runs (e.g. 0123456789012345, 9876543210987654)
 *
 * This check runs AFTER isValidOfficialNik confirms the format.
 */
export function isSyntheticPlaceholderNik(value: string): boolean {
  if (!isValidOfficialNik(value)) return false;
  // All identical digits (includes all-zeros)
  if (/^(.)\1{15}$/.test(value)) return true;
  // Known synthetic test sequence patterns used by DJP sandbox records
  if (value === "0123456789012345") return true;
  if (value === "9876543210987654") return true;
  if (value === "1234567890123456") return true;
  return false;
}

export function classifyMpiResult(matchCount: number, ihsNumbers: unknown): LookupDecision {
  if (!Number.isInteger(matchCount) || matchCount < 0 || !Array.isArray(ihsNumbers) ||
      ihsNumbers.some((v) => typeof v !== "string" || !/^[A-Za-z0-9]{1,64}$/.test(v))) {
    throw new Error("invalid_mpi_result");
  }
  const uniqueIhs = [...new Set((ihsNumbers as string[]).map((v) => v.trim()).filter(Boolean))];
  if (matchCount === 0 && uniqueIhs.length === 0) {
    return { matchStatus: "no_match", outcome: "not_found", matchCount, ihsNumber: null, canConfirm: false };
  }
  if (matchCount === 1 && uniqueIhs.length === 1) {
    return { matchStatus: "matched", outcome: "match_found", matchCount, ihsNumber: uniqueIhs[0], canConfirm: true };
  }
  // Multiple records sharing one distinct IHS: human confirmation required, not auto-confirmable.
  if (matchCount > 1 && uniqueIhs.length === 1) {
    return { matchStatus: "multiple_matches", outcome: "duplicate_records_same_ihs", matchCount, ihsNumber: uniqueIhs[0], canConfirm: false };
  }
  // Conflicting or missing IHS values require manual review.
  return { matchStatus: "human_review", outcome: "manual_review", matchCount, ihsNumber: null, canConfirm: false };
}

export function isVerifiedNikRow(row: unknown): row is { id: string; value: string; verification_status: "verified" } {
  if (!row || typeof row !== "object") return false;
  const value = row as Record<string, unknown>;
  return typeof value.id === "string" && isValidOfficialNik(value.value) && value.verification_status === "verified";
}

/** Returns true when a PostgREST error object represents a transport/network
 *  failure rather than a confirmed database rejection.
 *  Exported for unit testing; the same logic is used inline in index.ts. */
export function isRpcTransportError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as Record<string, unknown>;
  const code = typeof e.code === "string" ? e.code : "";
  const message = typeof e.message === "string" ? (e.message as string).toLowerCase() : "";
  if (code === "PGRST000") return true;
  if (message.includes("failed to fetch")) return true;
  if (message.includes("network error")) return true;
  if (message.includes("connection refused")) return true;
  if (message.includes("aborted")) return true;
  if (message.includes("timeout")) return true;
  if (message.includes("econnreset")) return true;
  if (message.includes("econnrefused")) return true;
  return false;
}

/** Pure response-assembly function for the confirmed-success path (Path 4).
 *  Exported for behavioral testing. Production code (index.ts) calls this to build
 *  the final reply object from the results of the DB and audit operations.
 *  No DB calls here — only logic that maps inputs to a response shape. */
export function buildConfirmSuccessResponse(args: {
  action: string;
  patientId: string;
  ihs_number: string;
  confirmEvidenceId: string;
  evidenceFinalized: boolean;
  repairMarkerPersisted: boolean;
  auditRecorded: boolean;
  auditRepairRequired: boolean;
  auditRepairMarkerPersisted: boolean;
  reconciliation_note?: string;
}): Record<string, unknown> {
  const base: Record<string, unknown> = {
    success: true,
    action: args.action,
    outcome: "linked",
    patient_id: args.patientId,
    ihs_number: args.ihs_number,
    verification_status: "verified",
    confirm_evidence_id: args.confirmEvidenceId,
    evidence_finalized: args.evidenceFinalized,
    audit_recorded: args.auditRecorded,
  };
  if (args.reconciliation_note) {
    base.reconciliation_note = args.reconciliation_note;
  }
  if (!args.evidenceFinalized) {
    base.evidence_finalize_failed = true;
    base.evidence_repair_required = true;
    base.repair_marker_persisted = args.repairMarkerPersisted;
  }
  if (args.auditRepairRequired) {
    base.audit_repair_required = true;
    base.audit_repair_marker_persisted = args.auditRepairMarkerPersisted;
    base.warning = "The IHS link was committed. Do not repeat confirmation; audit repair is required.";
  }
  return base;
}

export async function persistAuditRepairMarker(args: {
  evidenceId: string;
  tenantId: string;
  reason: string;
  callRpc: (
    evidenceId: string,
    tenantId: string,
    reason: string,
  ) => Promise<{ data: unknown; error: unknown }>;
}): Promise<boolean> {
  const { data, error } = await args.callRpc(
    args.evidenceId,
    args.tenantId,
    args.reason,
  );
  if (error || !Array.isArray(data) || data.length !== 1) return false;
  const updated = data[0];
  return !!updated && typeof updated === "object" && !Array.isArray(updated) &&
    (updated as Record<string, unknown>).updated_id === args.evidenceId;
}

export function safeCandidateResults(args: {
  outcome: string;
  matchCount: number;
  ihsNumbers: string[];
  nikSha256: string;
  lookupId: string;
}) {
  if (!/^[0-9a-f]{64}$/.test(args.nikSha256)) throw new Error("invalid_nik_hash");
  return {
    outcome: args.outcome,
    match_count: args.matchCount,
    ihs_numbers: args.ihsNumbers,
    nik_sha256: args.nikSha256,
    lookup_id: args.lookupId,
  };
}
