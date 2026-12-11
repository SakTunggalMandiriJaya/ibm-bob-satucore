import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { classifyPatientSearch, extractIhsNumbers, isConfirmableIhsSelection, isPlaceholderNik, isValidNik, MPI_IHS_SYSTEM } from "./policy.ts";

Deno.test("NIK validation accepts 16-digit values and rejects synthetic placeholders", () => {
  assertEquals(isValidNik("9104025209000006"), true);
  assertEquals(isValidNik("910402520900006"), false);
  assertEquals(isValidNik("9104025209000006A"), false);
  assertEquals(isValidNik("0000000000000004"), false);
  assertEquals(isPlaceholderNik("0000000000000004"), true);
  assertEquals(isPlaceholderNik("9104025209000006"), false);
  assertEquals(isValidNik(""), false);
  assertEquals(isValidNik(null), false);
});

Deno.test("extracts official IHS identifier from the SATUSEHAT MPI Bundle", () => {
  assertEquals(extractIhsNumbers({resourceType:"Bundle",total:1,entry:[{resource:{resourceType:"Patient",identifier:[{system:MPI_IHS_SYSTEM,use:"official",value:"P02280547535"}]}}]}), ["P02280547535"]);
});

Deno.test("does not infer IHS from Patient.id or non-official identifier", () => {
  assertEquals(extractIhsNumbers({resourceType:"Bundle",entry:[{resource:{resourceType:"Patient",id:"P02280547535",identifier:[{system:MPI_IHS_SYSTEM,use:"temp",value:"P02280547535"}]}}]}), []);
  assertEquals(classifyPatientSearch(1, []), "manual_review");
});

Deno.test("ignores non-Patient entries and deduplicates official IHS values", () => {
  const bundle={resourceType:"Bundle",total:2,entry:[
    {resource:{resourceType:"Patient",identifier:[{system:MPI_IHS_SYSTEM,use:"official",value:"P02280547535"}]}},
    {resource:{resourceType:"OperationOutcome",id:"ignored"}}
  ]};
  assertEquals(extractIhsNumbers(bundle), ["P02280547535"]);
});

Deno.test("classifies zero, unique and ambiguous search results", () => {
  assertEquals(classifyPatientSearch(0, []), "not_found");
  assertEquals(classifyPatientSearch(1, ["P02280547535"]), "match_found");
  assertEquals(classifyPatientSearch(2, ["P02280547535", "P03647103112"]), "manual_review");
  assertEquals(classifyPatientSearch(2, ["P02280547535"]), "duplicate_records_same_ihs");
  assertEquals(classifyPatientSearch(3, ["P02280547535"]), "duplicate_records_same_ihs");
  assertEquals(classifyPatientSearch(2, []), "manual_review");
});

Deno.test("allows explicit confirmation when multiple MPI records share one IHS", () => {
  assertEquals(isConfirmableIhsSelection(2, ["P02280547535"], "P02280547535"), true);
});

Deno.test("blocks confirmation for zero matches, multiple IHS values, or a changed selected IHS", () => {
  assertEquals(isConfirmableIhsSelection(0, [], "P02280547535"), false);
  assertEquals(isConfirmableIhsSelection(2, ["P02280547535", "P03647103112"], "P02280547535"), false);
  assertEquals(isConfirmableIhsSelection(1, ["P02280547535"], "P03647103112"), false);
  assertEquals(isConfirmableIhsSelection(1, ["P02280547535"], ""), false);
});
