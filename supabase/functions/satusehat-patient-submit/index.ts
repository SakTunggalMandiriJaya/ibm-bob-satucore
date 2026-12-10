import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { isFreshMpiNoMatch } from "./policy.ts";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, x-client-info, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Cache-Control": "no-store"
};
const reply = (body: unknown, status=200) => Response.json(body,{status,headers:CORS});
const safeJson = async (r: Response) => {
  const raw = await r.text();
  try { return JSON.parse(raw); } catch { return { raw_body_excerpt: raw.slice(0,2000) }; }
};

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, "0")).join("");
}

const NIK_SYSTEM = "https://fhir.kemkes.go.id/id/nik";
const IHS_SYSTEM = "https://fhir.kemkes.go.id/id/ihs-number";
const BRIDGE_HOST = "vpwt4mhknc.execute-api.ap-southeast-3.amazonaws.com";

async function signBridgeAssertion(claims: Record<string, string | number>) {
  const secret = Deno.env.get("SATUSEHAT_PATIENT_CREATE_ASSERTION_SECRET") ?? "";
  if (new TextEncoder().encode(secret).length < 32) throw new Error("bridge_assertion_configuration");
  const b64url = (bytes: Uint8Array) => {
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
  };
  const header = b64url(new TextEncoder().encode(JSON.stringify({alg:"HS256",typ:"JWT"})));
  const payload = b64url(new TextEncoder().encode(JSON.stringify(claims)));
  const message = header + "." + payload;
  const key = await crypto.subtle.importKey("raw",new TextEncoder().encode(secret),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC",key,new TextEncoder().encode(message)));
  return message + "." + b64url(signature);
}

function validatePatientCreatePayload(patient: any): string {
  if (!patient || patient.resourceType !== "Patient") throw new Error("FHIR Patient resource required");
  if (!Array.isArray(patient.name) || !patient.name.some((item: any) =>
      typeof item?.text === "string" && item.text.trim().length > 0)) {
    throw new Error("Patient.name text required");
  }
  if (typeof patient.birthDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(patient.birthDate) ||
      Number.isNaN(Date.parse(patient.birthDate)) || new Date(patient.birthDate).toISOString().slice(0,10) !== patient.birthDate) {
    throw new Error("Patient.birthDate required and must be a valid date");
  }
  if (!["male","female"].includes(patient.gender)) throw new Error("Patient.gender must be male or female for the MPI NIK workflow");
  if (!Array.isArray(patient.address) || patient.address.length === 0) throw new Error("Patient.address required");
  const requiredParts = ["province","city","district","village","rt","rw"];
  const hasAdministrativeAddress = patient.address.some((address: any) => {
    if (address?.use !== "home" || !Array.isArray(address?.line) ||
        !address.line.some((line: any) => typeof line === "string" && line.trim().length > 0) ||
        typeof address.city !== "string" || !address.city.trim() ||
        typeof address.postalCode !== "string" || !address.postalCode.trim() ||
        address.country !== "ID" || !Array.isArray(address.extension)) return false;
    return address.extension.some((outer: any) => {
      if (outer?.url !== "https://fhir.kemkes.go.id/r4/StructureDefinition/administrativeCode" ||
          !Array.isArray(outer.extension)) return false;
      const parts = new Map(outer.extension.map((item: any) => [item?.url, item?.valueCode]));
      return requiredParts.every(name => typeof parts.get(name) === "string" && String(parts.get(name)).trim().length > 0);
    });
  });
  if (!hasAdministrativeAddress) throw new Error("Patient.address requires home, line, city, postalCode, country ID and complete AdministrativeCode");
  const n = (Array.isArray(patient.identifier) ? patient.identifier : []).filter((x: any) =>
    x?.system === NIK_SYSTEM && x?.use === "official" && typeof x?.value === "string" && /^\\d{16}$/.test(x.value)
  );
  if (n.length !== 1) throw new Error("Exactly one official 16-digit NIK is required");
  return n[0].value;
}
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null,{status:204,headers:CORS});
  if (req.method !== "POST") return reply({success:false,error:"POST required"},405);
  const url=Deno.env.get("SUPABASE_URL"), anon=Deno.env.get("SUPABASE_ANON_KEY"), service=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !anon || !service) return reply({success:false,stage:"configuration",error:"Supabase runtime configuration missing"},500);
  const authHeader=req.headers.get("Authorization") ?? "";
  if (!authHeader.startsWith("Bearer ")) return reply({success:false,error:"Authentication required"},401);
  const userClient=createClient(url,anon,{global:{headers:{Authorization:authHeader}}});
  const {data:{user},error:userError}=await userClient.auth.getUser();
  if (userError || !user) return reply({success:false,error:"Invalid user session"},401);
  const admin=createClient(url,service,{auth:{persistSession:false,autoRefreshToken:false}});
  const input=await req.json().catch(()=>null);
  if (!input || typeof input!=="object") return reply({success:false,error:"JSON request body required"},400);
  const tenantId=String(input.tenant_id??"").trim();
  const resourceId=String(input.fhir_resource_id??"").trim();
  const approvalId=String(input.approval_id??"").trim();
  const idempotencyKey=String(input.idempotency_key??"").trim();
  if (!tenantId || !resourceId || !approvalId || !idempotencyKey) return reply({success:false,error:"tenant_id, fhir_resource_id, approval_id and idempotency_key are required"},400);
  if (!/^[0-9a-f-]{36}$/i.test(tenantId) || !/^[0-9a-f-]{36}$/i.test(resourceId) || !/^[0-9a-f-]{36}$/i.test(approvalId)) return reply({success:false,error:"Invalid identifier format"},400);
  if (idempotencyKey.length<16 || idempotencyKey.length>200) return reply({success:false,error:"idempotency_key must be 16-200 characters"},400);
  const {data:member,error:memberErr}=await admin.from("tenant_members").select("role,status").eq("tenant_id",tenantId).eq("user_id",user.id).maybeSingle();
  if (memberErr) return reply({success:false,stage:"authorization",error:"Could not verify tenant membership"},500);
  if (!member || member.status!=="active" || !["tenant_admin","clinic_admin","data_manager","submitter"].includes(member.role)) return reply({success:false,stage:"authorization",error:"Active authorized tenant membership required"},403);
  const {data:resource,error:resourceErr}=await admin.from("fhir_resources").select("id,tenant_id,patient_id,resource_type,resource_id,fhir_version,profile_urls,payload,payload_hash,status").eq("id",resourceId).eq("tenant_id",tenantId).maybeSingle();
  if (resourceErr || !resource) return reply({success:false,stage:"resource",error:"FHIR resource not found in this tenant"},404);
  if (resource.resource_type!=="Patient" || resource.payload?.resourceType!=="Patient" || resource.fhir_version!=="4.0.1" || resource.status!=="approved") return reply({success:false,stage:"resource",error:"Only FHIR R4 Patient resources can be submitted by this endpoint"},409);
  if (!resource.patient_id) return reply({success:false,stage:"patient_scope",error:"FHIR Patient resource is not linked to a local Patient"},409);
  const {data:localPatient,error:localPatientErr}=await admin.from("patients").select("id,tenant_id,organization_id,active").eq("id",resource.patient_id).eq("tenant_id",tenantId).maybeSingle();
  if (localPatientErr || !localPatient?.active || !localPatient.organization_id) return reply({success:false,stage:"patient_scope",error:"Active tenant Patient and facility ownership are required"},409);
  let patientNik: string;
  try { patientNik = validatePatientCreatePayload(resource.payload); }
  catch (error) { return reply({success:false,stage:"patient_validation",error:error instanceof Error ? error.message : "Patient create payload is incomplete"},422); }
  const {data:nikIdentifiers,error:nikIdentifierErr}=await admin.from("patient_identifiers").select("id,value,verification_status").eq("tenant_id",tenantId).eq("patient_id",resource.patient_id).eq("system",NIK_SYSTEM);
  if (nikIdentifierErr || !nikIdentifiers || nikIdentifiers.length!==1 || nikIdentifiers[0].value!==patientNik) return reply({success:false,stage:"patient_identity",error:"FHIR NIK must match exactly one tenant-scoped local Patient NIK identifier"},409);
  const {data:existingIhs,error:existingIhsErr}=await admin.from("patient_identifiers").select("id").eq("tenant_id",tenantId).eq("patient_id",resource.patient_id).eq("system",IHS_SYSTEM).limit(1);
  if (existingIhsErr) return reply({success:false,stage:"patient_identity",error:"Could not verify whether the Patient already has an IHS link"},500);
  if (existingIhs?.length) return reply({success:false,stage:"mpi_gate",error:"This Patient already has a verified IHS number. Patient Create is blocked; use the MPI match workflow."},409);
  const {data:mpiDecision,error:mpiDecisionErr}=await admin.from("patient_identity_matches").select("id,matching_service,match_status,created_at").eq("tenant_id",tenantId).eq("patient_id",resource.patient_id).eq("matching_service","satusehat_mpi").order("created_at",{ascending:false}).limit(1).maybeSingle();
  if (mpiDecisionErr || !isFreshMpiNoMatch(mpiDecision)) return reply({success:false,stage:"mpi_gate",error:"A successful, recent SATUSEHAT MPI no-match result is required before Create Patient. Run MPI lookup again; errors and ambiguous matches cannot authorize creation."},409);
  const actualHash=String(resource.payload_hash??"");
  if (!/^[0-9a-f]{64}$/.test(actualHash)) return reply({success:false,stage:"integrity",error:"Stored FHIR payload hash is invalid"},409);
  const computedHash=await sha256(stableJson(resource.payload));
  if (computedHash!==actualHash) return reply({success:false,stage:"integrity",error:"Actual FHIR payload differs from its stored integrity hash"},409);
  const {data:approval,error:approvalErr}=await admin.from("submission_approvals").select("id,tenant_id,fhir_resource_id,decision,approved_by,approved_payload_hash,decided_at").eq("id",approvalId).eq("tenant_id",tenantId).eq("fhir_resource_id",resourceId).maybeSingle();
  if (approvalErr || !approval) return reply({success:false,stage:"approval",error:"Exact-resource submission approval not found"},404);
  if (approval.decision!=="approved" || !approval.approved_by || approval.approved_payload_hash!==actualHash) return reply({success:false,stage:"approval",error:"Submission approval is missing, revoked, or does not match the exact FHIR payload"},409);
  const {data:approver}=await admin.from("tenant_members").select("role,status").eq("tenant_id",tenantId).eq("user_id",approval.approved_by).maybeSingle();
  if (!approver || approver.status!=="active" || !["tenant_admin","clinic_admin","reviewer","submitter"].includes(approver.role)) return reply({success:false,stage:"approval",error:"Approver is no longer an active authorized tenant member"},403);
  const {data:connections,error:connErr}=await admin.from("satusehat_connections").select("id,tenant_id,organization_id,environment,client_id_reference,client_secret_reference,token_url,api_base_url,connection_status,authorization_scope").eq("tenant_id",tenantId).eq("organization_id",localPatient.organization_id).eq("environment","sandbox");
  if (connErr || !connections || connections.length!==1) return reply({success:false,stage:"configuration",error:"Exactly one tested Sandbox connection for the Patient facility is required"},409);
  const connection=connections[0];
  const {data:org,error:orgErr}=await admin.from("organizations").select("id,tenant_id,satusehat_organization_id,active").eq("id",connection.organization_id).eq("tenant_id",tenantId).maybeSingle();
  if (orgErr || !org?.active || !org.satusehat_organization_id) return reply({success:false,stage:"facility_scope",error:"Active facility and SATUSEHAT Organization ID are required"},409);
  if (connection.connection_status!=="tested") return reply({success:false,stage:"connection_preflight",error:"Run and pass the Sandbox connectivity preflight before Patient submission"},409);
  const verifiedScopesRaw=Deno.env.get("SATUSEHAT_VERIFIED_FACILITY_SCOPES") ?? "";
  let verifiedScopes:Record<string,string[]>={};
  try { verifiedScopes=JSON.parse(verifiedScopesRaw); } catch { verifiedScopes={}; }
  if (!Array.isArray(verifiedScopes[tenantId]) || !verifiedScopes[tenantId].includes(org.satusehat_organization_id)) return reply({success:false,stage:"facility_scope",error:"This tenant and SATUSEHAT Organization ID are not in the backend-verified Sandbox facility-scope allowlist"},409);
  if (resource.payload?.managingOrganization?.identifier?.value && resource.payload.managingOrganization.identifier.value!==org.satusehat_organization_id) return reply({success:false,stage:"facility_scope",error:"FHIR Patient managingOrganization does not match the authorized facility"},409);
  const clientId=Deno.env.get(connection.client_id_reference);
  const clientSecret=Deno.env.get(connection.client_secret_reference);
  if (!clientId || !clientSecret) return reply({success:false,stage:"credentials",error:"Configured Sandbox credential references are not present in Edge Function Secrets"},409);
  const bridgeUrl=Deno.env.get("SATUSEHAT_AWS_PATIENT_CREATE_URL") ?? "";
  let bridgeParsed:URL; try { bridgeParsed=new URL(bridgeUrl); } catch { return reply({success:false,stage:"configuration",error:"AWS Patient-create bridge URL is not configured"},409); }
  if (bridgeParsed.protocol!=="https:" || bridgeParsed.hostname!==BRIDGE_HOST || bridgeParsed.pathname!=="/patient-create" || bridgeParsed.search || bridgeParsed.hash) return reply({success:false,stage:"configuration",error:"Only the approved AWS Patient-create bridge endpoint is permitted"},409);
  const {data:prior,error:priorErr}=await admin.from("integration_transactions").select("id,transaction_status,response_status,response_body,error_code,error_message_sanitized,fhir_resource_id,transaction_type").eq("tenant_id",tenantId).eq("idempotency_key",idempotencyKey).maybeSingle();
  if (priorErr) return reply({success:false,stage:"transaction",error:"Could not check idempotency ledger"},500);
  if (prior) {
    if (prior.fhir_resource_id!==resourceId || prior.transaction_type!=="patient_create") return reply({success:false,stage:"idempotency",error:"Idempotency key already belongs to a different FHIR resource or transaction type. No new submission was sent."},409);
    return reply({success:prior.transaction_status==="succeeded",replayed:true,transaction:prior},prior.transaction_status==="succeeded"?200:409);
  }
  const {data:tx,error:txErr}=await admin.from("integration_transactions").insert({
    tenant_id:tenantId,organization_id:org.id,connection_id:connection.id,fhir_resource_id:resourceId,
    transaction_type:"patient_create",endpoint:"/fhir-r4/v1/Patient",http_method:"POST",
    request_reference:resource.resource_id??resource.id,idempotency_key:idempotencyKey,
    transaction_status:"processing",submitted_at:new Date().toISOString()
  }).select("id").single();
  if (txErr || !tx) return reply({success:false,stage:"transaction",error:"Could not atomically claim this submission; check for an existing transaction before retrying"},409);
  const finish=async(status:string,extra:Record<string,unknown>)=>{
    const {error}=await admin.from("integration_transactions").update({...extra,transaction_status:status,responded_at:new Date().toISOString()}).eq("id",tx.id).eq("tenant_id",tenantId);
    if(error) throw new Error("transaction_persistence_failed");
  };
  let patientRequestStarted=false;
  let confirmedPatientId:string|null=null;
  let confirmedResponseStatus:number|null=null;
  let confirmedResponseBody:Record<string,unknown>|null=null;
  const markReconciliation=async()=>{
    if(!confirmedPatientId || !confirmedResponseBody || confirmedResponseStatus===null) return false;
    try {
      const {error}=await admin.from("integration_transactions").update({
        transaction_status:"reconciliation_required",
        response_status:confirmedResponseStatus,
        response_body:confirmedResponseBody,
        request_reference:confirmedPatientId,
        error_code:"post_submission_persistence_failure",
        error_message_sanitized:"SATUSEHAT confirmed Patient creation; local persistence requires reconciliation",
        responded_at:new Date().toISOString()
      }).eq("id",tx.id).eq("tenant_id",tenantId);
      return !error;
    } catch {
      return false;
    }
  };
  try {
    const now=Math.floor(Date.now()/1000);
    const credentialFingerprint=await sha256(clientId+":"+clientSecret);
    const assertion=await signBridgeAssertion({
      iss:"satucore-patient-create",aud:"satucore-patient-create-bridge",purpose:"patient_create",
      sub:user.id,tenant_id:tenantId,role:member.role,organization_id:localPatient.organization_id,
      satusehat_organization_id:org.satusehat_organization_id,patient_id:resource.patient_id,
      fhir_resource_id:resourceId,approval_id:approvalId,transaction_id:tx.id,
      idempotency_hash:await sha256(idempotencyKey),payload_hash:actualHash,
      nik_hash:await sha256(patientNik),credential_fingerprint:credentialFingerprint,iat:now,exp:now+60
    });
    patientRequestStarted=true;
    const response=await fetch(bridgeUrl,{
      method:"POST",redirect:"error",signal:AbortSignal.timeout(29000),
      headers:{
        Authorization:authHeader,"Content-Type":"application/json",
        "x-satucore-tenant-id":tenantId,
        "x-satucore-local-organization-id":localPatient.organization_id,
        "x-satucore-organization-id":org.satusehat_organization_id,
        "x-satucore-bridge-assertion":assertion
      },
      body:JSON.stringify({
        operation:"patient_create",patient_id:resource.patient_id,fhir_resource_id:resourceId,
        approval_id:approvalId,transaction_id:tx.id,idempotency_key:idempotencyKey,
        payload_hash:actualHash,patient:resource.payload
      })
    });
    const bridgeBody=await response.json().catch(()=>null);
    if (response.status===202 || bridgeBody?.stage==="reconciliation_required" || bridgeBody?.outcome==="unknown" || bridgeBody?.outcome==="created_unlinked") {
      await finish("reconciliation_required",{response_status:response.status,response_body:{stage:bridgeBody?.stage??null,outcome:bridgeBody?.outcome??null,upstream_status:bridgeBody?.upstream_status??null,remote_patient_id:bridgeBody?.remote_patient_id??null},request_reference:bridgeBody?.remote_patient_id??resource.resource_id??resource.id,error_code:"bridge_outcome_unknown",error_message_sanitized:"AWS Patient bridge reports an unknown or incomplete remote outcome; reconcile before retry"});
      await admin.from("audit_logs").insert({tenant_id:tenantId,actor_user_id:user.id,action:"satusehat.patient_create",entity_type:"integration_transaction",entity_id:tx.id,outcome:"pending",metadata:{environment:"sandbox",stage:"aws_bridge",fhir_resource_id:resourceId,approval_id:approvalId}});
      return reply({success:false,stage:"reconciliation_required",transaction_id:tx.id,error:"Patient creation outcome requires reconciliation. Do not retry."},202);
    }
    if (!response.ok || bridgeBody?.success!==true || bridgeBody?.stage!=="created" ||
        typeof bridgeBody?.remote_patient_id!=="string" || typeof bridgeBody?.ihs_number!=="string" ||
        bridgeBody?.ihs_identifier_system!==IHS_SYSTEM) {
      const status=Number.isInteger(response.status)?response.status:null;
      const minimized={stage:bridgeBody?.stage??null,outcome:bridgeBody?.outcome??null,upstream_status:bridgeBody?.upstream_status??null};
      await finish("failed",{response_status:status,response_body:minimized,error_code:"aws_patient_bridge_rejected",error_message_sanitized:"AWS bridge did not confirm Patient creation"});
      await admin.from("audit_logs").insert({tenant_id:tenantId,actor_user_id:user.id,action:"satusehat.patient_create",entity_type:"integration_transaction",entity_id:tx.id,outcome:"failure",metadata:{environment:"sandbox",http_status:status,fhir_resource_id:resourceId,approval_id:approvalId}});
      return reply({success:false,stage:"aws_bridge",http_status:status,transaction_id:tx.id,error:"AWS bridge did not confirm Patient creation"},502);
    }
    confirmedPatientId=bridgeBody.remote_patient_id;
    confirmedResponseStatus=Number(bridgeBody.upstream_status);
    confirmedResponseBody={resourceType:"Patient",id:bridgeBody.remote_patient_id,ihs_number:bridgeBody.ihs_number,ihs_identifier_system:IHS_SYSTEM};
    await finish("succeeded",{response_status:confirmedResponseStatus,response_body:confirmedResponseBody,request_reference:bridgeBody.remote_patient_id,error_code:null,error_message_sanitized:null});
    const {data:existingRemoteIhs,error:existingRemoteIhsError}=await admin.from("patient_identifiers").select("id,patient_id").eq("tenant_id",tenantId).eq("system",IHS_SYSTEM).eq("value",bridgeBody.ihs_number).maybeSingle();
    let ihsPersistError: unknown=existingRemoteIhsError;
    if (!ihsPersistError && existingRemoteIhs && existingRemoteIhs.patient_id!==resource.patient_id) ihsPersistError=new Error("IHS already linked to another local Patient");
    if (!ihsPersistError && existingRemoteIhs) {
      const {error}=await admin.from("patient_identifiers").update({verification_status:"verified",assigner:"SATUSEHAT"}).eq("id",existingRemoteIhs.id).eq("tenant_id",tenantId).eq("patient_id",resource.patient_id);
      ihsPersistError=error;
    } else if (!ihsPersistError) {
      const {error}=await admin.from("patient_identifiers").insert({tenant_id:tenantId,patient_id:resource.patient_id,system:IHS_SYSTEM,value:bridgeBody.ihs_number,identifier_type:"IHS",assigner:"SATUSEHAT",is_primary:false,verification_status:"verified"});
      ihsPersistError=error;
    }
    const {error:resourceUpdateError}=await admin.from("fhir_resources").update({status:"submitted",resource_id:bridgeBody.remote_patient_id}).eq("id",resourceId).eq("tenant_id",tenantId);
    const {error:auditError}=await admin.from("audit_logs").insert({tenant_id:tenantId,actor_user_id:user.id,action:"satusehat.patient_create",entity_type:"integration_transaction",entity_id:tx.id,outcome:"success",metadata:{environment:"sandbox",http_status:confirmedResponseStatus,fhir_resource_id:resourceId,remote_patient_id:bridgeBody.remote_patient_id,ihs_identifier_system:IHS_SYSTEM,approval_id:approvalId}});
    if(ihsPersistError || resourceUpdateError || auditError) {
      const reconciliationPersisted=await markReconciliation();
      return reply({success:false,stage:reconciliationPersisted?"reconciliation_required":"reconciliation_persistence_failed",reconciliation_persisted:reconciliationPersisted,satusehat_created:true,http_status:confirmedResponseStatus,transaction_id:tx.id,ihs_number:bridgeBody.ihs_number,error:"SATUSEHAT created the Patient; local identifier/resource/audit persistence requires reconciliation. Do not retry."},500);
    }
    return reply({success:true,stage:"submitted",http_status:confirmedResponseStatus,transaction_id:tx.id,remote_patient_id:bridgeBody.remote_patient_id,ihs_number:bridgeBody.ihs_number,ihs_identifier_system:IHS_SYSTEM},200);
  } catch {
    if(patientRequestStarted) {
      await finish("reconciliation_required",{error_code:"aws_bridge_outcome_unknown",error_message_sanitized:"AWS bridge transport or response outcome unknown; reconcile before retry"});
      await admin.from("audit_logs").insert({tenant_id:tenantId,actor_user_id:user.id,action:"satusehat.patient_create",entity_type:"integration_transaction",entity_id:tx.id,outcome:"pending",metadata:{environment:"sandbox",stage:"aws_bridge",fhir_resource_id:resourceId,approval_id:approvalId}});
      return reply({success:false,stage:"reconciliation_required",transaction_id:tx.id,error:"AWS bridge outcome is unknown. Check SATUSEHAT before any retry."},202);
    }
    await finish("failed",{error_code:"bridge_assertion_failed",error_message_sanitized:"AWS Patient bridge assertion could not be prepared"});
    return reply({success:false,stage:"aws_bridge_configuration",transaction_id:tx.id,error:"AWS Patient bridge configuration failed before request dispatch"},500);
  }
});