import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { classifyPatientSearch, extractIhsNumbers, isValidNik, IHS_SYSTEM } from "./policy.ts";

Deno.test("NIK validation accepts exactly 16 digits", () => {
  assertEquals(isValidNik("9271060312000001"), true);
  assertEquals(isValidNik("927106031200001"), false);
  assertEquals(isValidNik("9271060312000001A"), false);
  assertEquals(isValidNik(""), false);
  assertEquals(isValidNik(null), false);
});

Deno.test("extracts official IHS identifier from a FHIR Patient Bundle", () => {
  const bundle = {
    resourceType: "Bundle",
    total: 1,
    entry: [{
      resource: {
        resourceType: "Patient",
        id: "P02478375538",
        identifier: [{ system: IHS_SYSTEM, value: "P02478375538" }]
      }
    }]
  };
  assertEquals(extractIhsNumbers(bundle), ["P02478375538"]);
});

Deno.test("does not infer IHS from Patient.id when official identifier is absent", () => {
  const bundle = {
    resourceType: "Bundle",
    entry: [{ resource: { resourceType: "Patient", id: "P02478375538", identifier: [] } }]
  };
  assertEquals(extractIhsNumbers(bundle), []);
  assertEquals(classifyPatientSearch(1, []), "manual_review");
});

Deno.test("ignores non-Patient entries and deduplicates IHS values", () => {
  const bundle = {
    resourceType: "Bundle",
    total: 2,
    entry: [
      { resource: { resourceType: "Patient", id: "P02478375538", identifier: [{ system: IHS_SYSTEM, value: "P02478375538" }] } },
      { resource: { resourceType: "OperationOutcome", id: "ignored" } }
    ]
  };
  assertEquals(extractIhsNumbers(bundle), ["P02478375538"]);
});

Deno.test("classifies zero, unique and ambiguous search results", () => {
  assertEquals(classifyPatientSearch(0, []), "not_found");
  assertEquals(classifyPatientSearch(1, ["P02478375538"]), "match_found");
  assertEquals(classifyPatientSearch(2, ["P02478375538", "P03647103112"]), "manual_review");
  assertEquals(classifyPatientSearch(2, ["P02478375538"]), "manual_review");
});
