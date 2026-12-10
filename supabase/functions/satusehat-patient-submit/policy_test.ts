import { assertEquals } from "jsr:@std/assert";
import { isFreshMpiNoMatch, isVerifiedLocalNik } from "./policy.ts";

const NOW = Date.parse("2026-12-08T00:00:00.000Z");
const fresh = {
  matching_service: "satusehat_mpi",
  match_status: "no_match",
  created_at: new Date(NOW - 60_000).toISOString(),
};

Deno.test("fresh successful MPI no-match permits Create Patient gate", () => {
  assertEquals(isFreshMpiNoMatch(fresh, NOW), true);
});

Deno.test("stale MPI no-match is rejected", () => {
  assertEquals(isFreshMpiNoMatch({
    ...fresh,
    created_at: new Date(NOW - 16 * 60_000).toISOString(),
  }, NOW), false);
});

Deno.test("future MPI result is rejected", () => {
  assertEquals(isFreshMpiNoMatch({
    ...fresh,
    created_at: new Date(NOW + 60_000).toISOString(),
  }, NOW), false);
});

Deno.test("match result cannot authorize Create Patient", () => {
  assertEquals(isFreshMpiNoMatch({ ...fresh, match_status: "matched" }, NOW), false);
});

Deno.test("ambiguous result cannot authorize Create Patient", () => {
  assertEquals(isFreshMpiNoMatch({ ...fresh, match_status: "multiple_matches" }, NOW), false);
});

Deno.test("another matching service cannot authorize SATUSEHAT Patient creation", () => {
  assertEquals(isFreshMpiNoMatch({ ...fresh, matching_service: "local_mpi" }, NOW), false);
});

Deno.test("invalid decision timestamp is rejected", () => {
  assertEquals(isFreshMpiNoMatch({ ...fresh, created_at: "not-a-date" }, NOW), false);
});

Deno.test("missing decision is rejected", () => {
  assertEquals(isFreshMpiNoMatch(null, NOW), false);
});

import { isValidOfficialNik } from "./policy.ts";

Deno.test("accepts exactly 16 ASCII digits as an official NIK", () => {
  assertEquals(isValidOfficialNik("1234567890123456"), true);
});

Deno.test("rejects official NIK values shorter or longer than 16 digits", () => {
  assertEquals(isValidOfficialNik("123456789012345"), false);
  assertEquals(isValidOfficialNik("12345678901234567"), false);
});

Deno.test("rejects letters, whitespace, and empty official NIK values", () => {
  assertEquals(isValidOfficialNik("123456789012345A"), false);
  assertEquals(isValidOfficialNik("123456789012345 "), false);
  assertEquals(isValidOfficialNik(""), false);
});

Deno.test("rejects non-string official NIK values", () => {
  assertEquals(isValidOfficialNik(null), false);
  assertEquals(isValidOfficialNik(1234567890123456), false);
});

Deno.test("verified local NIK matching the FHIR NIK is accepted", () => {
  assertEquals(isVerifiedLocalNik({ value: "1234567890123456", verification_status: "verified" }, "1234567890123456"), true);
});

Deno.test("unverified local NIK is rejected even when the value matches", () => {
  assertEquals(isVerifiedLocalNik({ value: "1234567890123456", verification_status: "unverified" }, "1234567890123456"), false);
});

Deno.test("local NIK with invalid or unknown verification status is rejected", () => {
  assertEquals(isVerifiedLocalNik({ value: "1234567890123456", verification_status: "unknown" }, "1234567890123456"), false);
  assertEquals(isVerifiedLocalNik({ value: "1234567890123456", verification_status: "invalid" }, "1234567890123456"), false);
});

Deno.test("local NIK value mismatch is rejected", () => {
  assertEquals(isVerifiedLocalNik({ value: "1234567890123455", verification_status: "verified" }, "1234567890123456"), false);
});
