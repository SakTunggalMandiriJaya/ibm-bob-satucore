import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  IHS_SYSTEMS, FACILITY_MRN_SYSTEM_PREFIX, buildProposedIdentifiers,
  identifiersPreserved, remotePatientMatchesLocal, resolveConfirmedIhs, hasUniqueRemoteIhs, sha256,
} from "./policy.ts";

const CORS={"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"authorization, apikey, x-client-info, content-type","Access-Control-Allow-Methods":"POST, OPTIONS","Cache-Control":"no-store"};
const reply=(body:unknown,status=200)=>Response.json(body,{status,headers:CORS});
const FHIR_PATH="/fhir-r4/v1";
const uuid=(v:string)=>/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);
const safeText=(v:string)=>v.replace(/[\r\n\t]/g," ").slice(0,240);
const PREVIEW_ROLES=new Set(["tenant_admin","clinic_admin","data_manager","reviewer"]);
const APPROVE_ROLES=new Set(["tenant_admin","clinic_admin","reviewer"]);
const SEND_ROLES=new Set(["tenant_admin","clinic_admin","submitter"]);

class FlowError extends Error { constructor(readonly category:string,readonly status=409){super(category);} }

async function getToken(tokenUrl:string,clientId:string,clientSecret:string) {
  const response=await fetch(tokenUrl,{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded",Accept:"application/json"},
    body:new URLSearchParams({client_id:clientId,client_secret:clientSecret}),redirect:"error",signal:AbortSignal.timeout(20000)});
  const body=await response.json().catch(()=>null);
  if(!response.ok||typeof body?.access_token!=="string") throw new FlowError("sandbox_oauth_failed",502);
  return body.access_token as string;
}
async function fhirGet(apiBase:string,path:string,token:string) {
  const response=await fetch(apiBase+path,{method:"GET",headers:{Authorization:"Bearer "+token,Accept:"application/fhir+json"},redirect:"error",signal:AbortSignal.timeout(20000)});
  const body=await response.json().catch(()=>null);
  return {response,body};
}
function patientName(names:any):string {
  if(!Array.isArray(names)) return "";
  const n=names.find((x:any)=>x?.use==="official")??names[0];
  return String(n?.text||[...(n?.prefix??[]),...(n?.given??[]),n?.family,...(n?.suffix??[])].filter(Boolean).join(" "));
}
async function audit(admin:any,tenantId:string,userId:string,action:string,operationId:string,outcome:string,metadata:Record<string,unknown>={}) {
  const {error}=await admin.from("audit_logs").insert({tenant_id:tenantId,actor_user_id:userId,action,entity_type:"patient_mrn_linkage",
    entity_id:operationId,outcome,metadata:{environment:"sandbox",...metadata}});
  if(error) throw new FlowError("audit_persistence_failed",500);
}
async function updateOperation(admin:any,tenantId:string,id:string,values:Record<string,unknown>) {
  const {error}=await admin.from("patient_mrn_linkage_operations").update({...values,updated_at:new Date().toISOString()})
    .eq("id",id).eq("tenant_id",tenantId);
  if(error) throw new FlowError("operation_persistence_failed",500);
}
async function getOperation(admin:any,tenantId:string,id:string) {
  const {data,error}=await admin.from("patient_mrn_linkage_operations").select("*").eq("id",id).eq("tenant_id",tenantId).maybeSingle();
  if(error) throw new FlowError("operation_lookup_failed",500);
  if(!data) throw new FlowError("operation_not_found",404);
  return data;
}

Deno.serve(async(req:Request)=>{
  if(req.method==="OPTIONS") return new Response(null,{status:204,headers:CORS});
  if(req.method!=="POST") return reply({success:false,error:"POST required"},405);
  const supabaseUrl=Deno.env.get("SUPABASE_URL"),anon=Deno.env.get("SUPABASE_ANON_KEY"),service=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if(!supabaseUrl||!anon||!service) return reply({success:false,error:"Backend configuration incomplete"},500);
  const authorization=req.headers.get("Authorization")??"";
  if(!authorization.startsWith("Bearer ")) return reply({success:false,error:"Authentication required"},401);
  const userClient=createClient(supabaseUrl,anon,{global:{headers:{Authorization:authorization}}});
  const {data:auth,error:authError}=await userClient.auth.getUser();
  if(authError||!auth.user) return reply({success:false,error:"Invalid user session"},401);
  const input=await req.json().catch(()=>null);
  if(!input||typeof input!=="object"||Array.isArray(input)) return reply({success:false,error:"JSON request body required"},400);
  const tenantId=String(input.tenant_id??"").trim(),action=String(input.action??"").trim();
  if(!uuid(tenantId)||!["preview","approve","send","verify"].includes(action)) return reply({success:false,error:"Valid tenant_id and action are required"},400);
  const admin=createClient(supabaseUrl,service,{auth:{persistSession:false,autoRefreshToken:false}});
  const {data:member,error:memberError}=await admin.from("tenant_members").select("role,status")
    .eq("tenant_id",tenantId).eq("user_id",auth.user.id).maybeSingle();
  if(memberError) return reply({success:false,error:"Could not verify tenant membership"},500);
  if(!member||member.status!=="active") return reply({success:false,error:"Active tenant membership required"},403);
  const roles=action==="preview"?PREVIEW_ROLES:action==="approve"?APPROVE_ROLES:action==="send"?SEND_ROLES:new Set([...PREVIEW_ROLES,...SEND_ROLES]);
  if(!roles.has(member.role)) return reply({success:false,error:"Your tenant role is not authorized for this MRN linkage action"},403);

  const loadPatient=async(id:string)=>{
    const {data,error}=await admin.from("patients").select("id,tenant_id,organization_id,local_mrn,name,birth_date,administrative_gender,active")
      .eq("id",id).eq("tenant_id",tenantId).maybeSingle();
    if(error) throw new FlowError("patient_lookup_failed",500);
    if(!data||!data.active||!data.organization_id) throw new FlowError("active_tenant_patient_required",404);
    return data;
  };
  const loadOrg=async(organizationId:string)=>{
    const {data,error}=await admin.from("organizations").select("id,tenant_id,satusehat_organization_id,active")
      .eq("id",organizationId).eq("tenant_id",tenantId).maybeSingle();
    if(error||!data?.active||!data.satusehat_organization_id) throw new FlowError("active_satusehat_facility_required");
    return data;
  };
  const loadConnection=async(organizationId:string,connectionId?:string)=>{
    const {data,error}=await admin.from("satusehat_connections").select("id,tenant_id,organization_id,environment,client_id_reference,client_secret_reference,token_url,api_base_url,connection_status,authorization_scope")
      .eq("tenant_id",tenantId).eq("organization_id",organizationId).eq("environment","sandbox");
    if(error) throw new FlowError("sandbox_connection_lookup_failed",500);
    if(!data||data.length!==1||data[0].connection_status!=="tested") throw new FlowError("exactly_one_tested_facility_sandbox_connection_required");
    const c=data[0];
    if(connectionId&&connectionId!==c.id) throw new FlowError("requested_connection_is_not_the_unique_facility_connection");
    let token:URL,api:URL;
    try { token=new URL(c.token_url);api=new URL(c.api_base_url); } catch { throw new FlowError("sandbox_endpoint_configuration_invalid"); }
    if(token.protocol!=="https:"||api.protocol!=="https:"||token.hostname!=="api-satusehat-stg.dto.kemkes.go.id"||
      api.hostname!=="api-satusehat-stg.dto.kemkes.go.id"||token.pathname!=="/oauth2/v1/accesstoken"||
      token.searchParams.get("grant_type")!=="client_credentials"||
      !["","/fhir-r4/v1"].includes(api.pathname)) throw new FlowError("only_configured_satusehat_sandbox_endpoints_are_allowed");
    const clientId=c.client_id_reference?Deno.env.get(c.client_id_reference):undefined;
    const clientSecret=c.client_secret_reference?Deno.env.get(c.client_secret_reference):undefined;
    if(!clientId||!clientSecret) throw new FlowError("sandbox_credentials_not_configured");
    return {connection:c,tokenUrl:token.toString(),apiBase:api.origin+FHIR_PATH,clientId,clientSecret};
  };
  const loadIhs=async(patientId:string)=>{
    const {data,error}=await admin.from("patient_identifiers").select("system,value,verification_status")
      .eq("tenant_id",tenantId).eq("patient_id",patientId).in("system",[...IHS_SYSTEMS]);
    if(error) throw new FlowError("ihs_link_lookup_failed",500);
    const value=resolveConfirmedIhs(data??[]);
    if(!value) throw new FlowError("exactly_one_verified_ihs_link_required");
    return value;
  };
  const getRemote=async(apiBase:string,ihs:string,token:string)=>{
    const {response,body}=await fhirGet(apiBase+"/Patient/"+encodeURIComponent(ihs),token);
    if(!response.ok) throw new FlowError(response.status===404?"confirmed_remote_patient_not_found":"remote_patient_get_failed",502);
    if(!body||body.resourceType!=="Patient"||body.id!==ihs) throw new FlowError("remote_patient_identity_mismatch");
    return {patient:body,etag:response.headers.get("etag")};
  };

  try {
    if(action==="preview") {
      const patientId=String(input.patient_id??"").trim(),idempotencyKey=String(input.idempotency_key??"").trim();
      const connectionId=String(input.connection_id??"").trim()||undefined;
      if(!uuid(patientId)||idempotencyKey.length<16||idempotencyKey.length>200) return reply({success:false,error:"patient_id and an idempotency_key of 16-200 characters are required"},400);
      const patient=await loadPatient(patientId);
      const mrn=String(patient.local_mrn??"").trim();
      if(!mrn) throw new FlowError("facility_mrn_missing");
      const org=await loadOrg(patient.organization_id);
      const connection=await loadConnection(patient.organization_id,connectionId);
      const ihs=await loadIhs(patientId);
      const {data:mrnRows,error:mrnError}=await admin.from("patient_identifiers").select("id,value")
        .eq("tenant_id",tenantId).eq("patient_id",patientId).eq("system","urn:satucore:source-mrn");
      if(mrnError||!mrnRows||mrnRows.length!==1||mrnRows[0].value!==mrn) throw new FlowError("local_mrn_identifier_mismatch");
      const {data:owners,error:ownerError}=await admin.from("patients").select("id")
        .eq("tenant_id",tenantId).eq("organization_id",patient.organization_id).eq("local_mrn",mrn);
      if(ownerError||!owners||owners.length!==1||owners[0].id!==patientId) throw new FlowError("facility_mrn_not_unique");
      const token=await getToken(connection.tokenUrl,connection.clientId,connection.clientSecret);
      const {patient:remote,etag}=await getRemote(connection.apiBase,ihs,token);
      if(!hasUniqueRemoteIhs(remote.identifier,ihs)) throw new FlowError("remote_patient_ihs_identifier_not_unique");
      if(!remote.meta?.versionId&&!etag) throw new FlowError("remote_patient_version_metadata_required");
      const localName=patientName(patient.name);
      if(!remotePatientMatchesLocal({ihsNumber:ihs,birthDate:patient.birth_date??null,gender:patient.administrative_gender??null,name:localName||null},remote))
        throw new FlowError("remote_patient_demographics_do_not_match");
      if(!Array.isArray(remote.identifier)) throw new FlowError("remote_identifier_array_missing");
      const proposal=buildProposedIdentifiers(remote.identifier,org.satusehat_organization_id,mrn);
      if(proposal.outcome==="blocked") throw new FlowError(proposal.reason??"remote_identifier_conflict");
      const snapshot={tenantId,patientId,organizationId:org.id,connectionId:connection.connection.id,ihs,mrn,
        localDemographics:{name:localName||null,birthDate:patient.birth_date??null,gender:patient.administrative_gender??null},
        existingIdentifiers:remote.identifier,proposedIdentifiers:proposal.identifiers,
        sourceVersionId:remote.meta?.versionId??null,sourceLastUpdated:remote.meta?.lastUpdated??null,sourceEtag:etag};
      const payloadHash=await sha256(snapshot);
      const status=proposal.outcome==="already_linked"?"already_linked":"prepared";
      const {data:operation,error:insertError}=await admin.from("patient_mrn_linkage_operations").insert({
        tenant_id:tenantId,patient_id:patientId,organization_id:org.id,connection_id:connection.connection.id,
        target_ihs_number:ihs,local_mrn:mrn,idempotency_key:idempotencyKey,status,
        existing_identifiers:remote.identifier,proposed_identifiers:proposal.identifiers,
        source_version_id:snapshot.sourceVersionId,source_last_updated:snapshot.sourceLastUpdated,source_etag:etag,
        payload_hash:payloadHash,created_by:auth.user.id,
      }).select("id,status,payload_hash,created_at").single();
      if(insertError) {
        const {data:prior}=await admin.from("patient_mrn_linkage_operations").select("id,status,payload_hash,patient_id,local_mrn")
          .eq("tenant_id",tenantId).eq("idempotency_key",idempotencyKey).maybeSingle();
        if(!prior) throw new FlowError("preview_persistence_failed",500);
        if(prior.patient_id!==patientId||prior.local_mrn!==mrn||prior.payload_hash!==payloadHash) throw new FlowError("idempotency_key_reused_for_different_payload");
        return reply({success:true,action,operation:prior,replayed:true});
      }
      await audit(admin,tenantId,auth.user.id,"satusehat.patient_mrn_linkage_previewed",operation.id,"success",{payload_hash:payloadHash,organization_id:org.id,connection_id:connection.connection.id});
      return reply({success:true,action,operation,preview:{target_ihs_number:ihs,satusehat_organization_id:org.satusehat_organization_id,
        local_mrn:mrn,existing_identifier_count:remote.identifier.length,proposed_identifiers:proposal.identifiers,
        source_version_id:snapshot.sourceVersionId,etag_present:!!etag,payload_hash:payloadHash,outcome:proposal.outcome}});
    }

    const operationId=String(input.operation_id??"").trim();
    if(!uuid(operationId)) return reply({success:false,error:"operation_id is required"},400);
    const operation=await getOperation(admin,tenantId,operationId);

    if(action==="approve") {
      const suppliedHash=String(input.payload_hash??"").trim();
      if(operation.status!=="prepared"||suppliedHash!==operation.payload_hash) throw new FlowError("approval_hash_or_state_mismatch");
      const {data:updated,error}=await admin.from("patient_mrn_linkage_operations").update({
        status:"approved",approved_by:auth.user.id,approved_at:new Date().toISOString(),updated_at:new Date().toISOString(),
      }).eq("id",operationId).eq("tenant_id",tenantId).eq("status","prepared").eq("payload_hash",suppliedHash)
        .select("id,status,payload_hash,approved_by,approved_at").maybeSingle();
      if(error||!updated) throw new FlowError("approval_race_or_persistence_failure");
      await audit(admin,tenantId,auth.user.id,"satusehat.patient_mrn_linkage_approved",operationId,"success",{payload_hash:suppliedHash});
      return reply({success:true,action,operation:updated});
    }

    if(action==="send") {
      if(operation.status!=="approved"||!operation.approved_by||!operation.approved_at) throw new FlowError("human_approval_required");
      if(Deno.env.get("SATUSEHAT_MRN_PATCH_ENABLED")!=="true"||Deno.env.get("SATUSEHAT_MRN_PATCH_CONCURRENCY_VERIFIED")!=="true")
        throw new FlowError("mrn_patch_or_concurrency_feature_gate_disabled");
      const patient=await loadPatient(operation.patient_id);
      if(patient.organization_id!==operation.organization_id) throw new FlowError("patient_facility_changed_repreview_and_reapprove");
      if(String(patient.local_mrn??"").trim()!==operation.local_mrn) throw new FlowError("local_mrn_changed_repreview_and_reapprove");
      const {data:currentMrnOwners,error:currentMrnOwnersError}=await admin.from("patients").select("id")
        .eq("tenant_id",tenantId).eq("organization_id",operation.organization_id).eq("local_mrn",operation.local_mrn);
      if(currentMrnOwnersError||!currentMrnOwners||currentMrnOwners.length!==1||currentMrnOwners[0].id!==operation.patient_id)
        throw new FlowError("facility_mrn_no_longer_unique");
      const currentIhs=await loadIhs(operation.patient_id);
      if(currentIhs!==operation.target_ihs_number) throw new FlowError("confirmed_ihs_changed_repreview_and_reapprove");
      const {data:sourceMrnRows,error:sourceMrnError}=await admin.from("patient_identifiers").select("id,value")
        .eq("tenant_id",tenantId).eq("patient_id",operation.patient_id).eq("system","urn:satucore:source-mrn");
      if(sourceMrnError||!sourceMrnRows||sourceMrnRows.length!==1||sourceMrnRows[0].value!==operation.local_mrn)
        throw new FlowError("source_mrn_identifier_changed_repreview_and_reapprove");
      const {data:approver,error:approverError}=await admin.from("tenant_members").select("role,status")
        .eq("tenant_id",tenantId).eq("user_id",operation.approved_by).maybeSingle();
      if(approverError||!approver||approver.status!=="active"||!APPROVE_ROLES.has(approver.role))
        throw new FlowError("approver_is_not_active_or_authorized");
      const org=await loadOrg(operation.organization_id);
      const scopesRaw=Deno.env.get("SATUSEHAT_VERIFIED_FACILITY_SCOPES")??"";
      let scopes:Record<string,string[]>={};try{scopes=JSON.parse(scopesRaw);}catch{scopes={};}
      if(!Array.isArray(scopes[tenantId])||!scopes[tenantId].includes(org.satusehat_organization_id)) throw new FlowError("facility_not_in_verified_tenant_allowlist");
      const connection=await loadConnection(operation.organization_id,operation.connection_id);
      const token=await getToken(connection.tokenUrl,connection.clientId,connection.clientSecret);
      const metadata=await fhirGet(connection.apiBase+"/metadata",token);
      if(!metadata.response.ok||metadata.body?.resourceType!=="CapabilityStatement") throw new FlowError("sandbox_capability_statement_unavailable",502);
      const patientCapability=(metadata.body?.rest??[]).flatMap((r:any)=>r.resource??[]).find((r:any)=>r.type==="Patient");
      const interactions=patientCapability?.interaction?.map((i:any)=>i.code)??[];
      if(!interactions.includes("read")||!interactions.includes("update")) throw new FlowError("patient_read_update_not_advertised");
      const {patient:remote,etag}=await getRemote(connection.apiBase,operation.target_ihs_number,token);
      if(!Array.isArray(remote.identifier)) throw new FlowError("remote_identifier_array_missing");
      if(!hasUniqueRemoteIhs(remote.identifier,operation.target_ihs_number)) throw new FlowError("remote_patient_ihs_identifier_not_unique");
      if(!remote.meta?.versionId&&!etag) throw new FlowError("remote_patient_version_metadata_required");
      const localName=patientName(patient.name);
      if(!remotePatientMatchesLocal({ihsNumber:operation.target_ihs_number,birthDate:patient.birth_date??null,
        gender:patient.administrative_gender??null,name:localName||null},remote)) throw new FlowError("local_patient_demographics_changed_or_mismatch");
      const proposal=buildProposedIdentifiers(remote.identifier,org.satusehat_organization_id,operation.local_mrn);
      if(proposal.outcome!=="ready") throw new FlowError(proposal.outcome==="already_linked"?"mrn_already_linked_before_patch":proposal.reason??"remote_identifier_conflict");
      const snapshot={tenantId,patientId:operation.patient_id,organizationId:operation.organization_id,connectionId:operation.connection_id,
        ihs:operation.target_ihs_number,mrn:operation.local_mrn,
        localDemographics:{name:localName||null,birthDate:patient.birth_date??null,gender:patient.administrative_gender??null},
        existingIdentifiers:remote.identifier,proposedIdentifiers:proposal.identifiers,
        sourceVersionId:remote.meta?.versionId??null,sourceLastUpdated:remote.meta?.lastUpdated??null,sourceEtag:etag};
      if(await sha256(snapshot)!==operation.payload_hash) throw new FlowError("remote_patient_changed_repreview_and_reapprove");
      const patchBody=[{op:"replace",path:"/identifier",value:operation.proposed_identifiers}];
      const {data:claimed,error:claimError}=await admin.from("patient_mrn_linkage_operations").update({
        status:"sending",send_claimed_at:new Date().toISOString(),request_body:patchBody,updated_at:new Date().toISOString(),
      }).eq("id",operationId).eq("tenant_id",tenantId).eq("status","approved").eq("payload_hash",operation.payload_hash)
        .select("id").maybeSingle();
      if(claimError||!claimed) throw new FlowError("operation_already_claimed_or_state_changed");
      let patch:Response;
      try {
        patch=await fetch(connection.apiBase+"/Patient/"+encodeURIComponent(operation.target_ihs_number),{
          method:"PATCH",headers:{Authorization:"Bearer "+token,"Content-Type":"application/json",Accept:"application/fhir+json"},
          body:JSON.stringify(patchBody),redirect:"error",signal:AbortSignal.timeout(25000)});
      } catch {
        await updateOperation(admin,tenantId,operationId,{status:"reconciliation_required",error_category:"patch_transport_ambiguous",
          error_message_sanitized:"PATCH outcome is unknown. Verify with GET before any retry."});
        await audit(admin,tenantId,auth.user.id,"satusehat.patient_mrn_linkage_reconciliation_required",operationId,"pending",{reason:"patch_transport_ambiguous"});
        return reply({success:false,action,outcome:"reconciliation_required",operation_id:operationId,error:"PATCH outcome unknown. GET verification is required; no automatic retry."},202);
      }
      const responseText=await patch.text();
      let responseBody:any;try{responseBody=JSON.parse(responseText);}catch{responseBody={raw_body_excerpt:responseText.slice(0,2000)};}
      await updateOperation(admin,tenantId,operationId,{status:patch.ok?"sent":patch.status>=500?"reconciliation_required":"failed",
        response_status:patch.status,response_body:responseBody,sent_at:patch.ok?new Date().toISOString():null,
        error_category:patch.ok?null:patch.status>=500?"patch_outcome_ambiguous":"patch_rejected",
        error_message_sanitized:patch.ok?null:"SATUSEHAT PATCH returned HTTP "+patch.status});
      await audit(admin,tenantId,auth.user.id,"satusehat.patient_mrn_linkage_patch_result",operationId,patch.ok?"success":"failure",{http_status:patch.status,payload_hash:operation.payload_hash});
      if(!patch.ok) return reply({success:false,action,outcome:patch.status>=500?"reconciliation_required":"failed",operation_id:operationId,http_status:patch.status,
        error:"PATCH did not return success. Check the remote Patient before any retry."},patch.status>=500?202:502);
      const {patient:verified}=await getRemote(connection.apiBase,operation.target_ihs_number,token);
      const matches=Array.isArray(verified.identifier)&&JSON.stringify(verified.identifier)===JSON.stringify(operation.proposed_identifiers)&&
        identifiersPreserved(operation.existing_identifiers,verified.identifier);
      if(!matches) {
        await updateOperation(admin,tenantId,operationId,{status:"reconciliation_required",verification_body:verified,
          error_category:"post_patch_verification_mismatch",error_message_sanitized:"GET verification did not match the approved identifier array."});
        return reply({success:false,action,outcome:"reconciliation_required",operation_id:operationId,error:"PATCH succeeded but GET verification did not match approved payload."},202);
      }
      await updateOperation(admin,tenantId,operationId,{status:"verified",verification_body:verified,verified_at:new Date().toISOString()});
      await audit(admin,tenantId,auth.user.id,"satusehat.patient_mrn_linkage_verified",operationId,"success",{payload_hash:operation.payload_hash,http_status:patch.status});
      return reply({success:true,action,outcome:"verified",operation_id:operationId,http_status:patch.status,verified:true});
    }

    if(action==="verify") {
      if(!["sent","reconciliation_required"].includes(operation.status)) throw new FlowError("operation_not_ready_for_verification");
      const org=await loadOrg(operation.organization_id);
      const connection=await loadConnection(operation.organization_id,operation.connection_id);
      const token=await getToken(connection.tokenUrl,connection.clientId,connection.clientSecret);
      const {patient:remote}=await getRemote(connection.apiBase,operation.target_ihs_number,token);
      const system=FACILITY_MRN_SYSTEM_PREFIX+org.satusehat_organization_id;
      const hasMrn=Array.isArray(remote.identifier)&&remote.identifier.some((i:any)=>i?.system===system&&i?.value===operation.local_mrn);
      const verified=hasUniqueRemoteIhs(remote.identifier,operation.target_ihs_number)&&hasMrn&&identifiersPreserved(operation.existing_identifiers,remote.identifier);
      await updateOperation(admin,tenantId,operationId,{status:verified?"verified":"reconciliation_required",verification_body:remote,
        verified_at:verified?new Date().toISOString():null,error_category:verified?null:"verification_not_confirmed",
        error_message_sanitized:verified?null:"Remote GET has not confirmed the approved MRN and preserved identifiers."});
      await audit(admin,tenantId,auth.user.id,"satusehat.patient_mrn_linkage_verification_checked",operationId,verified?"success":"pending",{verified});
      return reply({success:true,action,outcome:verified?"verified":"reconciliation_required",operation_id:operationId,verified});
    }
  } catch(error) {
    const category=error instanceof FlowError?error.category:"unexpected_backend_error";
    const status=error instanceof FlowError?error.status:500;
    const operationId=String(input.operation_id??"").trim();
    if(action==="send"&&uuid(operationId)) {
      try {
        await admin.from("patient_mrn_linkage_operations").update({
          status:"reconciliation_required",error_category:category,
          error_message_sanitized:"Send step stopped after an unexpected backend error; verify the remote Patient before any retry.",
          updated_at:new Date().toISOString(),
        }).eq("id",operationId).eq("tenant_id",tenantId).eq("status","sending");
      } catch { /* best-effort reconciliation marker; never retry the PATCH automatically */ }
    }
    console.error(JSON.stringify({event:"satusehat_patient_mrn_linkage_blocked",action,category}));
    return reply({success:false,action,category,error:safeText(category)},status);
  }
  return reply({success:false,error:"Unsupported action"},400);
});
