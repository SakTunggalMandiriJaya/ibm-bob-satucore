import { describe, expect, it } from "vitest";
import { applyDemoCorrection, getDemoJourneyProgress } from "../src/lib/demo-workflow";

const base = {
  rowCount: 3,
  scanReviewed: true,
  mappingCount: 4,
  allMappingsApproved: true,
  mappingsConfirmed: true,
  reviewAcknowledged: true,
  validationFresh: true,
  validationOutcome: "passed" as const,
  warningsAcknowledged: false,
};

describe("unauthenticated Patient demo workflow", () => {
  it("does not complete SCAN before the user reviews it", () => {
    const progress = getDemoJourneyProgress({ ...base, scanReviewed: false });
    expect(progress.upload).toBe(true);
    expect(progress.scan).toBe(false);
    expect(progress.map).toBe(false);
  });

  it("requires explicit mapping confirmation and human review", () => {
    expect(getDemoJourneyProgress({ ...base, mappingsConfirmed: false }).map).toBe(false);
    expect(getDemoJourneyProgress({ ...base, reviewAcknowledged: false }).review).toBe(false);
  });

  it("does not mark failed or stale validation complete", () => {
    expect(getDemoJourneyProgress({ ...base, validationOutcome: "failed" }).validate).toBe(false);
    expect(getDemoJourneyProgress({ ...base, validationFresh: false }).validate).toBe(false);
  });

  it("requires acknowledgement of warnings and never completes approval or SEND", () => {
    const warning = getDemoJourneyProgress({ ...base, validationOutcome: "warning" });
    expect(warning.validate).toBe(false);
    expect(getDemoJourneyProgress({ ...base, validationOutcome: "warning", warningsAcknowledged: true }).validate).toBe(true);
    expect(warning.approval).toBe(false);
    expect(warning.send).toBe(false);
  });

  it("keeps original values in correction evidence without mutating the source array", () => {
    const source = [{ patient_name: "Synthetic Patient" }];
    const result = applyDemoCorrection(source, {
      rowIndex: 0,
      sourceField: "patient_name",
      targetField: "name",
      correctedValue: "Corrected Synthetic Patient",
      reason: "Verified against synthetic source evidence",
    }, "2026-11-30T00:00:00.000Z");

    expect(source[0].patient_name).toBe("Synthetic Patient");
    expect(result.rows[0].patient_name).toBe("Corrected Synthetic Patient");
    expect(result.correction.originalValue).toBe("Synthetic Patient");
    expect(result.correction.reason).toBe("Verified against synthetic source evidence");
  });

  it("rejects missing correction reason or invalid row", () => {
    expect(() => applyDemoCorrection([{ mrn: "SYN-1" }], {
      rowIndex: 0, sourceField: "mrn", targetField: "identifier",
      correctedValue: "SYN-2", reason: "",
    })).toThrow(/reason/);
    expect(() => applyDemoCorrection([], {
      rowIndex: 0, sourceField: "mrn", targetField: "identifier",
      correctedValue: "SYN-2", reason: "Synthetic evidence",
    })).toThrow(/outside/);
  });
});
