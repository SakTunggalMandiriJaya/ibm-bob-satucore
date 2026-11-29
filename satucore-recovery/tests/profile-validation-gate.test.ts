import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  isCurrentSatusehatPatientProfileValidation,
  SATUSEHAT_PATIENT_PROFILE_URL,
  SATUSEHAT_PROFILE_SCOPE,
  SATUSEHAT_PROFILE_VALIDATOR,
} from "../supabase/functions/satusehat-patient-submit/profile-validation-gate";

const resource = {
  resource_type: "Patient",
  fhir_version: "4.0.1",
  payload_hash: "a".repeat(64),
  profile_urls: [SATUSEHAT_PATIENT_PROFILE_URL],
};

const evidence = {
  validator: SATUSEHAT_PROFILE_VALIDATOR,
  validator_version: "1.0.0",
  conformance_scope: SATUSEHAT_PROFILE_SCOPE,
  outcome: "passed",
  issues: [],
  payload_hash: "a".repeat(64),
  profile_urls: [SATUSEHAT_PATIENT_PROFILE_URL],
};

describe("SATUSEHAT Patient profile SEND gate", () => {
  it("accepts a passing result bound to the exact Patient payload and profile set", () => {
    expect(isCurrentSatusehatPatientProfileValidation(resource, evidence)).toBe(true);
  });

  it("rejects missing evidence and local-only validation evidence", () => {
    expect(isCurrentSatusehatPatientProfileValidation(resource, null)).toBe(false);
    expect(isCurrentSatusehatPatientProfileValidation(resource, {
      ...evidence,
      validator: "satucore-patient-local",
      conformance_scope: "local_deterministic_checks; fhir_r4_structure_partial; satusehat_profile_not_executed",
    })).toBe(false);
  });

  it("rejects failed, warning, or issue-bearing profile results", () => {
    expect(isCurrentSatusehatPatientProfileValidation(resource, { ...evidence, outcome: "failed" })).toBe(false);
    expect(isCurrentSatusehatPatientProfileValidation(resource, { ...evidence, outcome: "warning" })).toBe(false);
    expect(isCurrentSatusehatPatientProfileValidation(resource, { ...evidence, issues: [{ code: "invalid" }] })).toBe(false);
  });

  it("rejects evidence for a different payload or profile set", () => {
    expect(isCurrentSatusehatPatientProfileValidation(resource, { ...evidence, payload_hash: "b".repeat(64) })).toBe(false);
    expect(isCurrentSatusehatPatientProfileValidation(resource, { ...evidence, profile_urls: ["https://example.invalid/Patient"] })).toBe(false);
    expect(isCurrentSatusehatPatientProfileValidation({ ...resource, profile_urls: [] }, evidence)).toBe(false);
  });

  it("rejects unsupported resource/version and missing validator version", () => {
    expect(isCurrentSatusehatPatientProfileValidation({ ...resource, resource_type: "Observation" }, evidence)).toBe(false);
    expect(isCurrentSatusehatPatientProfileValidation({ ...resource, fhir_version: "5.0.0" }, evidence)).toBe(false);
    expect(isCurrentSatusehatPatientProfileValidation(resource, { ...evidence, validator_version: "" })).toBe(false);
  });
});

describe("SATUSEHAT profile validation persistence and SEND enforcement", () => {
  const migration = readFileSync(join(
    process.cwd(),
    "supabase",
    "migrations",
    "20261129100000_satusehat_patient_profile_send_gate.sql",
  ), "utf8");
  const submit = readFileSync(join(
    process.cwd(),
    "supabase",
    "functions",
    "satusehat-patient-submit",
    "index.ts",
  ), "utf8");

  it("persists the exact payload hash and evaluated profile URL set", () => {
    expect(migration).toMatch(/add column if not exists payload_hash text/i);
    expect(migration).toMatch(/add column if not exists profile_urls text\[\]/i);
    expect(migration).toMatch(/validation_results_satusehat_profile_evidence/i);
  });

  it("prevents authenticated clients from forging trusted profile validation evidence", () => {
    expect(migration).toMatch(/as restrictive[\s\S]*?for all[\s\S]*?to authenticated/i);
    expect(migration).toMatch(/using \(validator <> 'satusehat-patient-profile'\)/i);
    expect(migration).toMatch(/with check \(validator <> 'satusehat-patient-profile'\)/i);
  });

  it("checks the latest trusted validation record before any SATUSEHAT request", () => {
    const lookup = submit.indexOf('.from("validation_results")');
    const approval = submit.indexOf('.from("submission_approvals")');
    const tokenRequest = submit.indexOf('fetch(tokenUrl');
    const patientRequest = submit.indexOf('fetch(endpoint');
    expect(lookup).toBeGreaterThan(-1);
    expect(approval).toBeGreaterThan(lookup);
    expect(tokenRequest).toBeGreaterThan(lookup);
    expect(patientRequest).toBeGreaterThan(lookup);
    expect(submit).toMatch(/order\("validated_at",\{ascending:false\}\)/);
    expect(submit).toMatch(/satusehat_profile_validation_missing_or_stale/);
  });
});
