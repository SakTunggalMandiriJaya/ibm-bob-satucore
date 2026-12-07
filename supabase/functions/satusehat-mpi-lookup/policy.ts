export const NIK_SYSTEM = "https://fhir.kemkes.go.id/id/nik";
export const IHS_SYSTEM = "https://fhir.kemkes.go.id/id/ihs-number";

export function isValidNik(value: unknown): value is string {
  return typeof value === "string" && /^[0-9]{16}$/.test(value);
}

export function extractIhsNumbers(bundle: any): string[] {
  if (!bundle || bundle.resourceType !== "Bundle" || !Array.isArray(bundle.entry)) return [];
  const values = new Set<string>();
  for (const entry of bundle.entry) {
    const patient = entry?.resource;
    if (patient?.resourceType !== "Patient") continue;
    const identifiers = Array.isArray(patient.identifier) ? patient.identifier : [];
    const official = identifiers
      .filter((item: any) => item?.system === IHS_SYSTEM && typeof item?.value === "string")
      .map((item: any) => item.value.trim())
      .filter((value: string) => value.length > 0);
    for (const value of official) values.add(value);
  }
  return [...values];
}

export function classifyPatientSearch(total: number, ihsNumbers: string[]) {
  if (total === 0) return "not_found" as const;
  if (total !== 1 || ihsNumbers.length !== 1) return "manual_review" as const;
  return "match_found" as const;
}
