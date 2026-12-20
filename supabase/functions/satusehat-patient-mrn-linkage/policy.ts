export const IHS_SYSTEMS = [
  "https://fhir.kemkes.go.id/id/patient-ihs-number",
  "https://fhir.kemkes.go.id/id/ihs-number",
] as const;
export const FACILITY_MRN_SYSTEM_PREFIX = "http://sys-ids.kemkes.go.id/mrn/";

export function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(",")}}`;
}

export async function sha256(value: unknown): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(stableJson(value)));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function resolveConfirmedIhs(rows: Array<{system:string;value:string;verification_status:string}>): string | null {
  const matches = rows.filter((row) =>
    (IHS_SYSTEMS as readonly string[]).includes(row.system) &&
    row.verification_status === "verified" &&
    typeof row.value === "string" && /^[A-Za-z0-9]{1,64}$/.test(row.value)
  );
  return matches.length === 1 ? matches[0].value : null;
}

export function buildProposedIdentifiers(existing: unknown, organizationIhsId: string, mrn: string) {
  if (!Array.isArray(existing)) return { outcome:"blocked" as const, identifiers:[], reason:"remote_identifier_array_missing" };
  if (!organizationIhsId.trim() || !mrn.trim()) return { outcome:"blocked" as const, identifiers:existing, reason:"facility_or_mrn_missing" };
  const system = FACILITY_MRN_SYSTEM_PREFIX + organizationIhsId.trim();
  const matches = existing.filter((item:any) => item?.system === system);
  if (matches.length > 1) return { outcome:"blocked" as const, identifiers:existing, reason:"duplicate_facility_mrn_system" };
  if (matches.length === 1) {
    return matches[0]?.value === mrn.trim()
      ? { outcome:"already_linked" as const, identifiers:existing }
      : { outcome:"blocked" as const, identifiers:existing, reason:"facility_mrn_value_conflict" };
  }
  return { outcome:"ready" as const, identifiers:[...existing,{use:"official",system,value:mrn.trim()}] };
}

export function identifiersPreserved(before: unknown, after: unknown): boolean {
  if (!Array.isArray(before) || !Array.isArray(after)) return false;
  const remaining = [...after];
  for (const item of before) {
    const encoded = stableJson(item);
    const index = remaining.findIndex((candidate) => stableJson(candidate) === encoded);
    if (index < 0) return false;
    remaining.splice(index, 1);
  }
  return true;
}

export function normalizeName(value: unknown): string {
  return String(value ?? "").normalize("NFKC").trim().replace(/\s+/g," ").toLocaleLowerCase("en");
}

export function remotePatientMatchesLocal(local:any, remote:any): boolean {
  if (!remote || remote.resourceType !== "Patient" || remote.id !== local.ihsNumber) return false;
  if (local.birthDate && remote.birthDate !== local.birthDate) return false;
  if (local.gender && remote.gender !== local.gender) return false;
  if (local.name) {
    const names = Array.isArray(remote.name) ? remote.name.map((n:any) =>
      normalizeName(n.text || [...(n.prefix??[]),...(n.given??[]),n.family,...(n.suffix??[])].filter(Boolean).join(" "))
    ) : [];
    if (!names.includes(normalizeName(local.name))) return false;
  }
  return true;
}

export function hasUniqueRemoteIhs(identifiers: unknown, ihs: string): boolean {
  if (!Array.isArray(identifiers)) return false;
  const matches = identifiers.filter((item:any) =>
    (IHS_SYSTEMS as readonly string[]).includes(item?.system) &&
    item?.use === "official" && item?.value === ihs
  );
  return matches.length === 1;
}
