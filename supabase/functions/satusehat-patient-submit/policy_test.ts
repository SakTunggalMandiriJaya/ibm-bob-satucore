import { assertEquals } from "jsr:@std/assert";
import { isFreshMpiNoMatch } from "./policy.ts";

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
