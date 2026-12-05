# SATUSEHAT AWS Patient bridge (Sandbox only)

## Request path
Supabase Edge Function `satusehat-patient-submit` remains the policy and transaction authority:
1. Validate the caller JWT, active tenant role, canonical FHIR R4 Patient, stored payload hash, exact-resource approval, approver status, Sandbox connection and backend facility-scope allowlist.
2. Claim the unique `(tenant_id, idempotency_key)` transaction in Supabase before the external request.
3. Call API Gateway `POST /patient-submit` with the original caller Bearer token, `x-satucore-tenant-id`, `x-satucore-organization-id`, and the approved Patient payload.
4. API Gateway Lambda authorizer validates the token at Supabase Auth and queries `tenant_members` using the caller token and public key. RLS limits membership visibility; authorizer checks exact tenant, active status and submitter roles.
5. Bridge Lambda derives tenant/user/role only from API Gateway authorizer context, selects the tenant-specific Secrets Manager secret, obtains a Sandbox token and posts FHIR R4 Patient.
6. Edge Function persists the actual upstream status, minimized response/IHS number, resource status and audit. An unknown network outcome must be reconciled; never automatically retry.

## Lambda authorizer configuration
- HTTP API REQUEST Lambda authorizer.
- Payload format: `2.0`; simple responses enabled.
- Identity source: `$request.header.Authorization`.
- Result TTL: `0` (avoid cross-tenant cache reuse).
- Environment: `SUPABASE_URL`, `SUPABASE_ANON_KEY` (the Supabase publishable key is suitable for the `apikey` header; the caller JWT is separately verified by Supabase Auth).
- The authorizer must fail closed for missing headers, invalid token, no active membership, tenant mismatch, role mismatch, PostgREST/Auth errors.

## Patient bridge Lambda configuration
- Runtime Python 3.12+; handler `patient_bridge.lambda_handler`.
- Environment: `TENANT_SECRET_MAP` JSON mapping exact tenant UUIDs to Secrets Manager secret ARNs/names; the current Sandbox secret JSON uses `client_id` and `client_secret`; optional JSON key overrides `SATUSEHAT_CLIENT_ID_KEY` and `SATUSEHAT_CLIENT_SECRET_KEY`.
- Execution role: `SATUCORE-SATUSEHAT-PatientBridgeRole`, with `secretsmanager:GetSecretValue`/`DescribeSecret` limited to the TenantA and TenantB Sandbox secret ARNs plus CloudWatch Logs. `SATUCORE-SATUSEHAT-AuthorizerRole` has CloudWatch Logs only. Both dedicated roles have been created and verified in AWS account `776217095312`.
- Do not add Supabase service-role key or AWS access keys to this function or browser.
- Fixed SATUSEHAT Sandbox OAuth and FHIR endpoints; no caller-controlled URL.

## Supabase Edge Function configuration
Set the server-side Edge Function secret only after the AWS route is deployed:

```powershell
supabase secrets set SATUSEHAT_AWS_PATIENT_BRIDGE_URL=https://vpwt4mhknc.execute-api.ap-southeast-3.amazonaws.com/patient-submit --project-ref vffribtxjxzkydfwrqre
```

Do not set this in Vite/browser environment variables.

## API Gateway
- Add a separate `POST /patient-submit` route, Lambda integration payload 2.0, 30-second timeout.
- Attach the Lambda authorizer; keep existing `POST /connectivity-test` unchanged.
- Grant API Gateway invoke permission only to the authorizer and bridge functions for this API/stage.
- Deploy the stage only after review and successful tests.

## Safety / rollback
- Never use real patient data or NIK in tests.
- No automatic retries for ambiguous network outcomes.
- Rollback: disable/remove only the new `POST /patient-submit` route and restore the previous Edge Function source; preserve the existing connectivity route and probe.
- A successful OAuth/metadata probe is not proof of Patient create integration.
