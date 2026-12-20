import {
  buildProposedIdentifiers, identifiersPreserved, resolveConfirmedIhs, hasUniqueRemoteIhs,
  stableJson, remotePatientMatchesLocal,
} from "./policy.ts";

Deno.test("only one verified IHS linkage is accepted", () => {
  const row={system:"https://fhir.kemkes.go.id/id/patient-ihs-number",value:"IHS123",verification_status:"verified"};
  if(resolveConfirmedIhs([row])!=="IHS123") throw new Error("unique verified IHS should pass");
  if(resolveConfirmedIhs([row,{...row,system:"https://fhir.kemkes.go.id/id/ihs-number"}])!==null) throw new Error("two IHS rows must block");
  if(resolveConfirmedIhs([{...row,verification_status:"unverified"}])!==null) throw new Error("unverified IHS must block");
});

Deno.test("proposal preserves the full remote identifier array", () => {
  const before=[{system:"urn:existing",value:"A"},{system:"https://fhir.kemkes.go.id/id/nik",value:"synthetic"}];
  const result=buildProposedIdentifiers(before,"ORG-123","MRN-001");
  if(result.outcome!=="ready"||result.identifiers.length!==3) throw new Error("one MRN should be appended");
  if(!identifiersPreserved(before,result.identifiers)) throw new Error("existing identifier was lost");
});

Deno.test("existing identical MRN is a no-op; conflicting MRN blocks", () => {
  const system="http://sys-ids.kemkes.go.id/mrn/ORG-123";
  if(buildProposedIdentifiers([{system,value:"MRN-001"}],"ORG-123","MRN-001").outcome!=="already_linked") throw new Error("identical MRN must be a no-op");
  if(buildProposedIdentifiers([{system,value:"MRN-OLD"}],"ORG-123","MRN-001").outcome!=="blocked") throw new Error("conflicting MRN must block");
});

Deno.test("stable JSON sorts object keys deterministically", () => {
  if(stableJson({b:2,a:1})!==stableJson({a:1,b:2})) throw new Error("hash input must be stable");
});

Deno.test("remote Patient identity and available demographics must match", () => {
  const local={ihsNumber:"IHS123",birthDate:"1980-01-01",gender:"male",name:"Example Person"};
  const remote={resourceType:"Patient",id:"IHS123",birthDate:"1980-01-01",gender:"male",name:[{text:"Example Person"}]};
  if(!remotePatientMatchesLocal(local,remote)) throw new Error("matching synthetic Patient should pass");
  if(remotePatientMatchesLocal(local,{...remote,id:"OTHER"})) throw new Error("different logical id must block");
});

Deno.test("remote Patient must expose exactly one official IHS identifier", () => {
  const one=[{system:"https://fhir.kemkes.go.id/id/ihs-number",use:"official",value:"IHS123"}];
  if(!hasUniqueRemoteIhs(one,"IHS123")) throw new Error("one official IHS should pass");
  if(hasUniqueRemoteIhs([...one,{...one[0]}],"IHS123")) throw new Error("duplicate IHS must block");
  if(hasUniqueRemoteIhs([{...one[0],use:"usual"}],"IHS123")) throw new Error("non-official IHS must block");
});
