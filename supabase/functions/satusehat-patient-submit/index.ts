import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, x-client-info, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Cache-Control": "no-store"
};
const reply = (body: unknown, status=200) => Response.json(body,{status,headers:CORS});
const safeJson = async (r: Response) => {
  const raw = await r.text();
  try { return JSON.parse(raw); } catch { return {}; }
};

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, "0")).join("");
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

async function signBridgeAssertion(claims: Record<string, string | number>): Promise<string> {
  const secret = Deno.env.get("SATUSEHAT_BRIDGE_ASSERTION_SECRET") ?? "";
  if (new TextEncoder().encode(secret).length < 32) {
    throw new Error("SATUSEHAT bridge assertion secret is missing or too short");
  }
  const header = base64UrlEncode(new TextEncoder().encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const payload = base64UrlEncode(new TextEncoder().encode(JSON.stringify(claims)));
  const signingInput = header + "." + payload;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signingInput)));
  return signingInput + "." + base64UrlEncode(signature);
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
  const {data:tenant,error:tenantErr}=await admin.from("tenants").select("id,status").eq("id",tenantId).maybeSingle();
  if (tenantErr) return reply({success:false,stage:"authorization",error:"Could not verify tenant status"},500);
  if (!tenant || tenant.status!=="active") return reply({success:false,stage:"authorization",error:"Tenant is not active"},403);
  const {data:resource,error:resourceErr}=await admin.from("fhir_resources").select("id,tenant_id,patient_id,created_by,resource_type,resource_id,fhir_version,profile_urls,payload,payload_hash,status").eq("id",resourceId).eq("tenant_id",tenantId).maybeSingle();
  if (resourceErr || !resource) return reply({success:false,stage:"resource",error:"FHIR resource not found in this tenant"},404);
  if (resource.resource_type!=="Patient" || resource.payload?.resourceType!=="Patient" || resource.fhir_version!=="4.0.1" || resource.status!=="approved") return reply({success:false,stage:"resource",error:"Only FHIR R4 Patient resources can be submitted by this endpoint"},409);
  if (!resource.patient_id) return reply({success:false,stage:"facility_scope",error:"FHIR Patient resource is not linked to a canonical SATUCORE patient"},409);
  const {data:patientRecord,error:patientErr}=await admin.from("patients").select("id,tenant_id,organization_id").eq("id",resource.patient_id).eq("tenant_id",tenantId).maybeSingle();
  if (patientErr || !patientRecord?.organization_id) return reply({success:false,stage:"facility_scope",error:"Canonical Patient facility could not be verified"},409);
  const actualHash=String(resource.payload_hash??"");
  if (!/^[0-9a-f]{64}$/.test(actualHash)) return reply({success:false,stage:"integrity",error:"Stored FHIR payload hash is invalid"},409);
  const computedHash=await sha256(stableJson(resource.payload));
  if (computedHash!==actualHash) return reply({success:false,stage:"integrity",error:"Actual FHIR payload differs from its stored integrity hash"},409);
  const {data:approval,error:approvalErr}=await admin.from("submission_approvals").select("id,tenant_id,fhir_resource_id,decision,approved_by,approved_payload_hash,decided_at").eq("id",approvalId).eq("tenant_id",tenantId).eq("fhir_resource_id",resourceId).maybeSingle();
  if (approvalErr || !approval) return reply({success:false,stage:"approval",error:"Exact-resource submission approval not found"},404);
  if (approval.decision!=="approved" || !approval.approved_by || approval.approved_payload_hash!==actualHash) return reply({success:false,stage:"approval",error:"Submission approval is missing, revoked, or does not match the exact FHIR payload"},409);
  if (!resource.created_by || approval.approved_by===resource.created_by) return reply({success:false,stage:"approval",error:"Independent human approval by a different active user is required"},409);
  const {data:approver}=await admin.from("tenant_members").select("role,status").eq("tenant_id",tenantId).eq("user_id",approval.approved_by).maybeSingle();
  if (!approver || approver.status!=="active" || !["tenant_admin","clinic_admin","reviewer","submitter"].includes(approver.role)) return reply({success:false,stage:"approval",error:"Approver is no longer an active authorized tenant member"},403);
  const {data:connections,error:connErr}=await admin.from("satusehat_connections").select("id,tenant_id,organization_id,environment,client_id_reference,client_secret_reference,token_url,api_base_url,connection_status,authorization_scope").eq("tenant_id",tenantId).eq("organization_id",patientRecord.organization_id).eq("environment","sandbox");
  if (connErr || !connections || connections.length!==1) return reply({success:false,stage:"configuration",error:"Exactly one Sandbox connection for the Patient's facility is required"},409);
  const connection=connections[0];
  const {data:org,error:orgErr}=await admin.from("organizations").select("id,tenant_id,satusehat_organization_id,active").eq("id",patientRecord.organization_id).eq("tenant_id",tenantId).maybeSingle();
  if (orgErr || !org?.active || !org.satusehat_organization_id) return reply({success:false,stage:"facility_scope",error:"Active facility and SATUSEHAT Organization ID are required"},409);
  if (connection.connection_status!=="tested") return reply({success:false,stage:"connection_preflight",error:"Run and pass the Sandbox connectivity preflight before Patient submission"},409);
  if (!connection.client_id_reference || !connection.client_secret_reference) return reply({success:false,stage:"credentials",error:"Sandbox credential references are not configured for this facility"},409);
  const clientId=Deno.env.get(connection.client_id_reference);
  const clientSecret=Deno.env.get(connection.client_secret_reference);
  if (!clientId || !clientSecret) return reply({success:false,stage:"credentials",error:"Configured Sandbox credential references are not present in Edge Function Secrets"},409);
  const credentialFingerprint=await sha256(clientId+":"+clientSecret);
  const verifiedScopesRaw=Deno.env.get("SATUSEHAT_VERIFIED_FACILITY_SCOPES") ?? "";
  let verifiedScopes:Record<string,string[]>={};
  try { verifiedScopes=JSON.parse(verifiedScopesRaw); } catch { verifiedScopes={}; }
  if (!Array.isArray(verifiedScopes[tenantId]) || !verifiedScopes[tenantId].includes(org.satusehat_organization_id)) return reply({success:false,stage:"facility_scope",error:"This tenant and SATUSEHAT Organization ID are not in the backend-verified Sandbox facility-scope allowlist"},409);
  if (resource.payload?.managingOrganization?.identifier?.value && resource.payload.managingOrganization.identifier.value!==org.satusehat_organization_id) return reply({success:false,stage:"facility_scope",error:"FHIR Patient managingOrganization does not match the authorized facility"},409);
  const tokenUrl=connection.token_url;
  const apiBase=connection.api_base_url?.replace(/\/+$/,"");
  let tokenParsed:URL,apiParsed:URL; try { tokenParsed=new URL(tokenUrl); apiParsed=new URL(apiBase); } catch { return reply({success:false,stage:"configuration",error:"Invalid Sandbox URL"},409); }
  if (!tokenUrl || !apiBase || tokenParsed.protocol!=="https:" || apiParsed.protocol!=="https:" || tokenParsed.hostname!=="api-satusehat-stg.dto.kemkes.go.id" || apiParsed.hostname!=="api-satusehat-stg.dto.kemkes.go.id" || tokenParsed.pathname!=="/oauth2/v1/accesstoken" || (apiParsed.pathname!=="" && apiParsed.pathname!=="/fhir-r4/v1") || tokenParsed.searchParams.get("grant_type")!=="client_credentials") return reply({success:false,stage:"configuration",error:"Only the documented SATUSEHAT Sandbox OAuth2 and FHIR API paths are permitted"},409);
  const awsBridgeUrl=Deno.env.get("SATUSEHAT_AWS_PATIENT_BRIDGE_URL") ?? "";
  const bridgeAssertionSecret=Deno.env.get("SATUSEHAT_BRIDGE_ASSERTION_SECRET") ?? "";
  if (new TextEncoder().encode(bridgeAssertionSecret).length < 32) return reply({success:false,stage:"configuration",error:"AWS bridge assertion secret is not configured or is too short"},500);
  let bridgeParsed:URL; try { bridgeParsed=new URL(awsBridgeUrl ?? ""); } catch { return reply({success:false,stage:"configuration",error:"AWS Patient bridge URL is not configured"},409); }
  if (bridgeParsed.protocol!=="https:" || bridgeParsed.hostname!=="vpwt4mhknc.execute-api.ap-southeast-3.amazonaws.com" || bridgeParsed.pathname!=="/patient-submit" || bridgeParsed.search || bridgeParsed.hash) return reply({success:false,stage:"configuration",error:"Only the approved SATUCORE Sandbox Patient bridge route is permitted"},409);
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
    const nowSeconds=Math.floor(Date.now()/1000);
    const bridgeAssertion=await signBridgeAssertion({
      iss:"satucore-patient-submit",
      aud:"satucore-patient-bridge",
      sub:user.id,
      tenant_id:tenantId,
      role:member.role,
      organization_id:org.id,
      satusehat_organization_id:org.satusehat_organization_id,
      fhir_resource_id:resourceId,
      approval_id:approvalId,
      payload_hash:actualHash,
      credential_fingerprint:credentialFingerprint,
      idempotency_key:idempotencyKey,
      iat:nowSeconds,
      exp:nowSeconds+60
    });
    patientRequestStarted=true;
    const bridgeResponse=await fetch(awsBridgeUrl,{method:"POST",headers:{Authorization:authHeader,"Content-Type":"application/json","x-satucore-tenant-id":tenantId,"x-satucore-organization-id":org.satusehat_organization_id,"x-satucore-bridge-assertion":bridgeAssertion},body:JSON.stringify({patient:resource.payload}),redirect:"error",signal:AbortSignal.timeout(45000)});
    const bridgeBody=await safeJson(bridgeResponse);
    if (bridgeBody?.stage==="oauth" || bridgeBody?.stage==="configuration") {
      await finish("failed",{response_status:Number(bridgeBody.upstream_status??bridgeResponse.status),error_code:bridgeBody?.stage==="oauth"?"oauth_failed":"bridge_configuration_failed",error_message_sanitized:"AWS bridge rejected the request before sending a Patient resource"});
      await admin.from("audit_logs").insert({tenant_id:tenantId,actor_user_id:user.id,action:"satusehat.patient_create",entity_type:"integration_transaction",entity_id:tx.id,outcome:"failure",metadata:{environment:"sandbox",stage:bridgeBody?.stage,fhir_resource_id:resourceId,approval_id:approvalId}});
      return reply({success:false,stage:bridgeBody?.stage,http_status:Number(bridgeBody.upstream_status??bridgeResponse.status),transaction_id:tx.id,error:"AWS bridge did not send a Patient request to SATUSEHAT"},502);
    }
    if (bridgeBody?.stage==="outcome_unknown" || (bridgeResponse.status>=500 && !bridgeBody?.stage)) throw new Error("aws_bridge_outcome_unknown");
    if (!["submitted","satusehat_response"].includes(String(bridgeBody?.stage))) throw new Error("aws_bridge_unrecognized_response");
    const responseStatus=Number(bridgeBody?.http_status??bridgeResponse.status);
    const responseBody=bridgeBody?.response??{};
    const response={ok:bridgeResponse.ok && bridgeBody?.success===true,status:responseStatus};
    const isFhirSuccess=response.ok && responseBody?.resourceType==="Patient" && typeof responseBody?.id==="string";
    const minimized={resourceType:responseBody?.resourceType??null,id:responseBody?.id??null,issue:Array.isArray(responseBody?.issue)?responseBody.issue.slice(0,10).map((x:any)=>({severity:x?.severity??null,code:x?.code??null})):undefined,meta:responseBody?.meta??undefined};
    if (isFhirSuccess) {
      confirmedPatientId=responseBody.id;
      confirmedResponseStatus=response.status;
      confirmedResponseBody=minimized;
      await finish("succeeded",{response_status:response.status,response_body:minimized,request_reference:responseBody.id,error_code:null,error_message_sanitized:null});
      const {error:resourceUpdateError}=await admin.from("fhir_resources").update({status:"submitted",resource_id:responseBody.id}).eq("id",resourceId).eq("tenant_id",tenantId);
      const {error:connectionUpdateError}=await admin.from("satusehat_connections").update({connection_status:"tested",last_tested_at:new Date().toISOString(),updated_at:new Date().toISOString()}).eq("id",connection.id).eq("tenant_id",tenantId);
      const {error:auditError}=await admin.from("audit_logs").insert({tenant_id:tenantId,actor_user_id:user.id,action:"satusehat.patient_create",entity_type:"integration_transaction",entity_id:tx.id,outcome:"success",metadata:{environment:"sandbox",http_status:response.status,fhir_resource_id:resourceId,returned_ihs_number:responseBody.id,approval_id:approvalId}});
      if(resourceUpdateError || connectionUpdateError || auditError) {
        const reconciliationPersisted = await markReconciliation();
        return reply({
          success:false,
          stage:reconciliationPersisted ? "reconciliation_required" : "reconciliation_persistence_failed",
          reconciliation_persisted:reconciliationPersisted,
          satusehat_created:true,
          http_status:response.status,
          transaction_id:tx.id,
          ihs_number:responseBody.id,
          error:reconciliationPersisted
            ? "SATUSEHAT created the Patient; local persistence requires reconciliation. Do not submit again."
            : "SATUSEHAT created the Patient, but the reconciliation status could not be saved locally. Do not retry. Verify the IHS number manually."
        },500);
      }
      return reply({success:true,stage:"submitted",http_status:response.status,transaction_id:tx.id,ihs_number:responseBody.id,response:minimized},200);
    }
    await finish("failed",{response_status:response.status,response_body:minimized,error_code:"fhir_create_rejected",error_message_sanitized:"SATUSEHAT rejected the Patient create request"});
    await admin.from("audit_logs").insert({tenant_id:tenantId,actor_user_id:user.id,action:"satusehat.patient_create",entity_type:"integration_transaction",entity_id:tx.id,outcome:"failure",metadata:{environment:"sandbox",http_status:response.status,fhir_resource_id:resourceId,approval_id:approvalId}});
    return reply({success:false,stage:"satusehat_response",http_status:response.status,transaction_id:tx.id,response:minimized,error:"SATUSEHAT did not confirm Patient creation"},502);
  } catch {
    if(confirmedPatientId) {
      const reconciliationPersisted = await markReconciliation();
      return reply({
        success:false,
        stage:reconciliationPersisted ? "reconciliation_required" : "reconciliation_persistence_failed",
        reconciliation_persisted:reconciliationPersisted,
        satusehat_created:true,
        http_status:confirmedResponseStatus,
        transaction_id:tx.id,
        ihs_number:confirmedPatientId,
        error:reconciliationPersisted
          ? "SATUSEHAT confirmed Patient creation; local persistence requires reconciliation. Do not submit again."
          : "SATUSEHAT confirmed Patient creation, but the reconciliation status could not be saved locally. Do not retry. Verify the IHS number manually."
      },500);
    }
    if (!patientRequestStarted) {
      await finish("failed",{error_code:"bridge_assertion_failed",error_message_sanitized:"Could not create the signed approval assertion; no Patient request was sent"});
      await admin.from("audit_logs").insert({tenant_id:tenantId,actor_user_id:user.id,action:"satusehat.patient_create",entity_type:"integration_transaction",entity_id:tx.id,outcome:"failure",metadata:{environment:"sandbox",stage:"bridge_assertion",fhir_resource_id:resourceId,approval_id:approvalId}});
      return reply({success:false,stage:"bridge_assertion",transaction_id:tx.id,error:"Could not authorize the exact approved payload; no Patient request was sent"},502);
    }
    await finish("retry_pending",{error_code:"network_outcome_unknown",error_message_sanitized:"Network outcome unknown; do not automatically retry until SATUSEHAT is checked for the Patient"});
    await admin.from("audit_logs").insert({tenant_id:tenantId,actor_user_id:user.id,action:"satusehat.patient_create",entity_type:"integration_transaction",entity_id:tx.id,outcome:"pending",metadata:{environment:"sandbox",fhir_resource_id:resourceId,approval_id:approvalId}});
    return reply({success:false,stage:"network",transaction_id:tx.id,error:"Submission outcome is unknown. Check SATUSEHAT before any retry."},502);
  }
});