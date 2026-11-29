import { describe, expect, it } from "vitest";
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
