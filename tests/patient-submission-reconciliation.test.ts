import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

describe("P1.3 Patient submission reconciliation safeguards", () => {
  const sourcePath = join(
    process.cwd(),
    "supabase",
    "functions",
    "satusehat-patient-submit",
    "index.ts"
  );

  const source = readFileSync(sourcePath, "utf8");

  it("uses SATUSEHAT Patient JSON media type and rejects an empty returned id", () => {
    expect(source).toContain('"Content-Type":"application/json",Accept:"application/json"');
    expect(source).toContain('typeof responseBody?.id==="string" ? responseBody.id.trim() : ""');
    expect(source).toContain("returnedPatientId.length>0");
  });

  it("routes indeterminate 2xx and 5xx Patient POST responses to reconciliation", () => {
    expect(source).toContain('(response.status>=200 && response.status<300) || response.status>=500');
    expect(source).toContain('finish("reconciliation_required"');
    expect(source).toContain("remote_outcome_uncertain");
  });

  it("records whether audit persistence succeeded for OAuth and network failures", () => {
    expect(source).toContain("const recordAudit=async");
    expect(source).toContain('stage:"oauth",audit_persisted:auditPersisted');
    expect(source).toContain('stage:"reconciliation_required",audit_persisted:auditPersisted');
  });

  it("captures confirmed SATUSEHAT Patient response before local persistence", () => {
    const capture = source.indexOf("confirmedPatientId=returnedPatientId");
    const finishSuccess = source.indexOf('await finish("succeeded"');
    const resourceUpdate = source.indexOf('admin.from("fhir_resources").update');

    expect(capture).toBeGreaterThan(-1);
    expect(finishSuccess).toBeGreaterThan(capture);
    expect(resourceUpdate).toBeGreaterThan(finishSuccess);
    expect(source).toContain("confirmedResponseStatus=response.status");
    expect(source).toContain("confirmedResponseBody=minimized");
  });

  it("persists reconciliation status and confirmed Patient reference", () => {
    expect(source).toMatch(/transaction_status:"reconciliation_required"/);
    expect(source).toMatch(/request_reference:confirmedPatientId/);
    expect(source).toMatch(/response_status:confirmedResponseStatus/);
    expect(source).toMatch(/response_body:confirmedResponseBody/);
    expect(source).toMatch(/post_submission_persistence_failure/);
  });

  it("reconciliation helper safely returns false on recovery-write failure", () => {
    const helperStart = source.indexOf("const markReconciliation=async()=>");
    const helperEnd = source.indexOf("\n  try {", helperStart);
    const helper = source.slice(helperStart, helperEnd);

    expect(helper).toContain("return false;");
    expect(helper).not.toContain("await markReconciliation()");
    expect(helper).toContain("catch");
  });

  it("captures confirmed Patient ID before marking the transaction succeeded", () => {
    const capture = source.indexOf("confirmedPatientId=returnedPatientId");
    const success = source.indexOf('await finish("succeeded"');

    expect(capture).toBeGreaterThan(-1);
    expect(success).toBeGreaterThan(capture);
  });

  it("routes post-submission persistence errors to reconciliation", () => {
    const persistenceFailure = source.indexOf(
      "if(resourceUpdateError || connectionUpdateError || auditError)"
    );
    const recovery = source.indexOf("await markReconciliation()", persistenceFailure);
    const response = source.indexOf('stage:"reconciliation_required"', persistenceFailure);

    expect(persistenceFailure).toBeGreaterThan(-1);
    expect(recovery).toBeGreaterThan(persistenceFailure);
    expect(response).toBeGreaterThan(recovery);
    expect(source).toContain("satusehat_created:true");
  });

  it("handles confirmed creation in outer catch before unknown-network handling", () => {
    const outerCatch = source.lastIndexOf("} catch {");
    const confirmedBranch = source.indexOf("if(confirmedPatientId)", outerCatch);
    const unknownOutcome = source.indexOf('await finish("reconciliation_required"', outerCatch);

    expect(outerCatch).toBeGreaterThan(-1);
    expect(confirmedBranch).toBeGreaterThan(outerCatch);
    expect(unknownOutcome).toBeGreaterThan(confirmedBranch);
    expect(source).toContain("stage:\"reconciliation_required\"");
  });

  it("does not automatically retry when the network outcome is unknown", () => {
    expect(source).toContain('await finish("reconciliation_required"');
    expect(source).toContain("network_outcome_unknown");
    expect(source).toContain("returnedPatientId.length>0");
    expect(source).toContain('"Content-Type":"application/json",Accept:"application/json"');
    expect(source).not.toContain('finish("retry_pending"');
    expect(source).toMatch(/Check SATUSEHAT before any retry/i);
  });
});