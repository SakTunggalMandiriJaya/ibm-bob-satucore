import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import {
  ACTIONS, canRunAction, isActiveMembershipForTenant, isKnownAction,
  isPermittedIdentifierSystem, summarizePatientResponse,
  validateConnectivityActionInput, redactDiagnostic
} from "./policy.mjs";

test("permits only authorized roles for sensitive integration actions", () => {
  assert.equal(canRunAction("clinic_admin", ACTIONS.PREFLIGHT), true);
  assert.equal(canRunAction("clinician", ACTIONS.PATIENT_SEARCH_BY_IDENTIFIER), true);
  assert.equal(canRunAction("auditor", ACTIONS.PATIENT_GET), false);
  assert.equal(canRunAction("clinician", ACTIONS.PREFLIGHT), false);
});

test("requires active membership for the exact tenant and user", () => {
  const m={tenant_id:"tenant-a",user_id:"user-a",status:"active"};
  assert.equal(isActiveMembershipForTenant(m,"tenant-a","user-a"),true);
  assert.equal(isActiveMembershipForTenant(m,"tenant-b","user-a"),false);
  assert.equal(isActiveMembershipForTenant(m,"tenant-a","user-b"),false);
  assert.equal(isActiveMembershipForTenant({...m,status:"invited"},"tenant-a","user-a"),false);
});

test("rejects mislabeled MPI action and minimizes Patient results", () => {
  assert.equal(isKnownAction("mpi_lookup"),false);
  assert.equal(isPermittedIdentifierSystem("https://fhir.kemkes.go.id/id/nik"),true);
  assert.equal(isPermittedIdentifierSystem("https://example.invalid/id/nik"),false);
  assert.deepEqual(summarizePatientResponse({resourceType:"Bundle",total:2,entry:[{},{}]}),{resource_type:"Bundle",result_count:2});
  assert.deepEqual(summarizePatientResponse({resourceType:"Patient",id:"sensitive",name:[{text:"Sensitive"}],birthDate:"2000-01-01",gender:"female",identifier:[{value:"sensitive"}]}),{
    resource_type:"Patient",patient_found:true,active:null,identifier_count:1,name_present:true,birth_date_present:true,gender_present:true
  });
});

test("requires identifier and explicit permitted system", () => {
  assert.deepEqual(validateConnectivityActionInput(ACTIONS.PATIENT_SEARCH_BY_IDENTIFIER,{identifier:" SYNTHETIC-001 ",system:" https://fhir.kemkes.go.id/id/nik "}),{ok:true,identifier:"SYNTHETIC-001",system:"https://fhir.kemkes.go.id/id/nik",ihs:""});
  assert.equal(validateConnectivityActionInput(ACTIONS.PATIENT_SEARCH_BY_IDENTIFIER,{system:"https://fhir.kemkes.go.id/id/nik"}).reason,"missing_identifier");
  assert.equal(validateConnectivityActionInput(ACTIONS.PATIENT_SEARCH_BY_IDENTIFIER,{identifier:"SYNTHETIC-001"}).reason,"invalid_identifier_system");
  assert.equal(validateConnectivityActionInput(ACTIONS.PATIENT_SEARCH_BY_IDENTIFIER,{identifier:"SYNTHETIC-001",system:"https://example.invalid/id/nik"}).ok,false);
});

test("requires IHS number for Patient GET and trims it", () => {
  assert.deepEqual(validateConnectivityActionInput(ACTIONS.PATIENT_GET,{ihs_number:" P-123456 "}),{ok:true,identifier:"",system:"",ihs:"P-123456"});
  assert.equal(validateConnectivityActionInput(ACTIONS.PATIENT_GET,{}).reason,"missing_ihs_number");
  assert.equal(validateConnectivityActionInput(ACTIONS.PATIENT_GET,{ihs_number:" "}).ok,false);
});

test("does not impose Patient identifier requirements on preflight", () => {
  assert.deepEqual(validateConnectivityActionInput(ACTIONS.PREFLIGHT,{}),{ok:true,identifier:"",system:"",ihs:""});
});

test("validates Patient input before pending audit, connection lookup and OAuth", () => {
  const source=readFileSync(new URL("./index.ts",import.meta.url),"utf8");
  const validation=source.indexOf("const validatedInput = validateConnectivityActionInput(");
  const rejection=source.indexOf("if (!validatedInput.ok)",validation);
  const pending=source.indexOf('await audit("pending"',rejection);
  const lookup=source.indexOf('.from("satusehat_connections")',pending);
  const oauth=source.indexOf("await getToken(",lookup);
  assert.ok(validation>=0 && rejection>validation && pending>rejection && lookup>pending && oauth>lookup);
  assert.equal(source.includes("NIK_SYSTEM"),false);
});

test("redacts OAuth JSON token and credential fields", () => {
  const out=redactDiagnostic('{"access_token":"abc123","client_secret":"shh","client_id":"client-1"}');
  for (const secret of ["abc123","shh","client-1"]) assert.equal(out.includes(secret),false);
});

test("preserves Authorization Bearer shape while redacting token", () => {
  assert.equal(redactDiagnostic("Authorization: Bearer xyz987"),"Authorization: Bearer [redacted]");
  assert.equal(redactDiagnostic('{"authorization":"Bearer json-token"}'),'{"authorization":"Bearer [redacted]"}');
});

test("redacts exact configured credentials in arbitrary text", () => {
  assert.equal(redactDiagnostic("provider echoed secret-value",["secret-value"]),"provider echoed [redacted]");
});

test("redacts credential-like values in HTML excerpts and caps output", () => {
  const out=redactDiagnostic('<html>access_token=html-token Bearer html-bearer</html>');
  assert.equal(out.includes("html-token"),false);
  assert.equal(out.includes("html-bearer"),false);
  assert.equal(redactDiagnostic("x".repeat(700)).length,500);
});

test("redacts credentials beyond the former 500-character cutoff before truncating", () => {
  const secret="late-boundary-secret";
  const out=redactDiagnostic("x".repeat(495)+secret+" trailing diagnostic", [secret]);
  assert.equal(out.includes(secret),false);
  assert.equal(out.length,500);
  // The redaction marker starts beyond the 500-character output cap and may itself be truncated.
});

test("redacts a credential-like field that begins at the former truncation boundary", () => {
  const secret="late-token-value";
  const out=redactDiagnostic("x".repeat(492)+' access_token="'+secret+'" trailing', []);
  assert.equal(out.includes(secret),false);
  assert.equal(out.length,500);
});
