import { assertEquals } from "jsr:@std/assert";
import { redactDiagnostic } from "../policy.mjs";

Deno.test("redacts OAuth JSON credential and token fields", () => {
  const input = '{"access_token":"abc123","client_secret":"shh","client_id":"client-1"}';
  const output = redactDiagnostic(input);
  assertEquals(output.includes("abc123"), false);
  assertEquals(output.includes("shh"), false);
  assertEquals(output.includes("client-1"), false);
  assertEquals(output.includes("[redacted]"), true);
});

Deno.test("redacts Bearer authorization tokens", () => {
  assertEquals(redactDiagnostic("Authorization: Bearer xyz987"), "Authorization: Bearer [redacted]");
});

Deno.test("redacts exact configured credentials even outside named fields", () => {
  assertEquals(redactDiagnostic("provider echoed secret-value", ["secret-value"]), "provider echoed [redacted]");
});

Deno.test("redacts credential-like values in HTML gateway excerpts", () => {
  const output = redactDiagnostic('<html>access_token=html-token Bearer html-bearer</html>');
  assertEquals(output.includes("html-token"), false);
  assertEquals(output.includes("html-bearer"), false);
});

Deno.test("caps diagnostic output at 500 characters", () => {
  assertEquals(redactDiagnostic("x".repeat(700)).length, 500);
});
