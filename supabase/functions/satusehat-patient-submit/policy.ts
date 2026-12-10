export type MpiDecision = {
  matching_service?: unknown;
  match_status?: unknown;
  created_at?: unknown;
};

export function isFreshMpiNoMatch(
  decision: MpiDecision | null | undefined,
  nowMs = Date.now(),
  maxAgeMs = 15 * 60 * 1000,
): boolean {
  if (!decision || decision.matching_service !== "satusehat_mpi" || decision.match_status !== "no_match") {
    return false;
  }
  if (typeof decision.created_at !== "string" || !Number.isFinite(nowMs) || !Number.isFinite(maxAgeMs) || maxAgeMs <= 0) {
    return false;
  }
  const createdAt = Date.parse(decision.created_at);
  const age = nowMs - createdAt;
  return Number.isFinite(createdAt) && age >= 0 && age <= maxAgeMs;
}

export function isValidOfficialNik(value: unknown): value is string {
  return typeof value === "string" && /^[0-9]{16}$/.test(value);
}

export function isVerifiedLocalNik(
  identifier: { value?: unknown; verification_status?: unknown } | null | undefined,
  expectedNik: unknown,
): boolean {
  return !!identifier &&
    typeof expectedNik === "string" &&
    identifier.value === expectedNik &&
    identifier.verification_status === "verified";
}
