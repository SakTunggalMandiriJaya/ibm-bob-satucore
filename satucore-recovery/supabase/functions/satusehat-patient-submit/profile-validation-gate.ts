export const SATUSEHAT_PATIENT_PROFILE_URL =
  "https://fhir.kemkes.go.id/r4/StructureDefinition/Patient";
export const SATUSEHAT_PROFILE_VALIDATOR = "satusehat-patient-profile";
export const SATUSEHAT_PROFILE_SCOPE = "fhir_r4; satusehat_patient_profile";

type FhirResourceForValidation = {
  resource_type?: string;
  fhir_version?: string;
  payload_hash?: string | null;
  profile_urls?: string[] | null;
};

type ProfileValidationEvidence = {
  validator?: string;
  validator_version?: string | null;
  conformance_scope?: string;
  outcome?: string;
  issues?: unknown;
  payload_hash?: string | null;
  profile_urls?: string[] | null;
};

function sameStringSet(left: string[] | null | undefined, right: string[] | null | undefined): boolean {
  if (!Array.isArray(left) || !Array.isArray(right)) return false;
  if (left.length === 0 || left.length !== right.length) return false;
  const a = [...left].sort();
  const b = [...right].sort();
  return a.every((value, index) => value === b[index]);
}

/**
 * True only when the latest persisted validator evidence is a passing result
 * for this exact FHIR R4 Patient payload and exact profile URL set.
 */
export function isCurrentSatusehatPatientProfileValidation(
  resource: FhirResourceForValidation,
  evidence: ProfileValidationEvidence | null | undefined,
): boolean {
  return Boolean(
    evidence &&
    resource.resource_type === "Patient" &&
    resource.fhir_version === "4.0.1" &&
    typeof resource.payload_hash === "string" &&
    /^[0-9a-f]{64}$/.test(resource.payload_hash) &&
    Array.isArray(resource.profile_urls) &&
    resource.profile_urls.includes(SATUSEHAT_PATIENT_PROFILE_URL) &&
    evidence.validator === SATUSEHAT_PROFILE_VALIDATOR &&
    typeof evidence.validator_version === "string" &&
    evidence.validator_version.trim().length > 0 &&
    evidence.conformance_scope === SATUSEHAT_PROFILE_SCOPE &&
    evidence.outcome === "passed" &&
    Array.isArray(evidence.issues) &&
    evidence.issues.length === 0 &&
    evidence.payload_hash === resource.payload_hash &&
    sameStringSet(evidence.profile_urls, resource.profile_urls)
  );
}
