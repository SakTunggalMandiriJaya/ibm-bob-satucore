export type DemoValidationOutcome = "passed" | "warning" | "failed";

export interface DemoJourneyInput {
  rowCount: number;
  scanReviewed: boolean;
  mappingCount: number;
  allMappingsApproved: boolean;
  mappingsConfirmed: boolean;
  reviewAcknowledged: boolean;
  validationFresh: boolean;
  validationOutcome: DemoValidationOutcome | null;
  warningsAcknowledged: boolean;
}

/** Derive honest browser-demo progress. Approval and SEND are never demo-complete. */
export function getDemoJourneyProgress(input: DemoJourneyInput) {
  const upload = input.rowCount > 0;
  const scan = upload && input.scanReviewed;
  const map = scan && input.mappingCount > 0 && input.allMappingsApproved && input.mappingsConfirmed;
  const review = map && input.reviewAcknowledged;
  const validate =
    review &&
    input.validationFresh &&
    input.validationOutcome !== null &&
    input.validationOutcome !== "failed" &&
    (input.validationOutcome !== "warning" || input.warningsAcknowledged);

  return { upload, scan, map, review, validate, approval: false, send: false };
}

export interface DemoCorrection {
  rowIndex: number;
  sourceField: string;
  targetField: string;
  originalValue: string;
  correctedValue: string;
  reason: string;
  createdAt: string;
}

/** Return a new working-row array and immutable session-only correction evidence. */
export function applyDemoCorrection<T extends Record<string, unknown>>(
  rows: T[],
  correction: Omit<DemoCorrection, "originalValue" | "createdAt">,
  createdAt = new Date().toISOString(),
): { rows: T[]; correction: DemoCorrection } {
  const { rowIndex, sourceField, targetField, correctedValue, reason } = correction;
  if (!Number.isInteger(rowIndex) || rowIndex < 0 || rowIndex >= rows.length) {
    throw new Error("Correction row is outside the loaded demo dataset.");
  }
  if (!sourceField.trim() || !targetField.trim()) {
    throw new Error("Correction requires a mapped source and Patient field.");
  }
  if (!correctedValue.trim() || !reason.trim()) {
    throw new Error("A corrected value and human-review reason are required.");
  }

  const originalValue = String(rows[rowIndex][sourceField] ?? "");
  const evidence: DemoCorrection = {
    rowIndex,
    sourceField,
    targetField,
    originalValue,
    correctedValue: correctedValue.trim(),
    reason: reason.trim(),
    createdAt,
  };
  const nextRows = rows.map((row, index) =>
    index === rowIndex ? { ...row, [sourceField]: correctedValue.trim() } : row,
  );
  return { rows: nextRows, correction: evidence };
}
