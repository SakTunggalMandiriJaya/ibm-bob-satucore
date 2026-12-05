# SATUSEHAT AWS Patient bridge (Sandbox only)

## Current implementation boundary

The Supabase Edge Function `satusehat-patient-submit` remains the transaction authority. The AWS bridge is an outbound transport component and must not accept a caller-supplied Patient resource on membership authorization alone.

The approved request path is:

1. Edge Function validates the caller JWT and active tenant membership.
2. It verifies the tenant is active, the FHIR R4 Patient resource is stored and approved, the stored payload hash matches the actual payload, the exact approval is active and bound to that hash, and the approver remains an active authorized tenant member distinct from the FHIR resource creator.
3. It resolves the canonical Patient record to its tenant-owned local Organization, then verifies that facility's Sandbox connection, active Organization, SATUSEHAT Organization ID and backend facility-scope allowlist.
4. It atomically claims the unique `(tenant_id, idempotency_key)` transaction in Supabase before any external request.
5. It creates a short-lived HS256 assertion (60-second lifetime) binding the user, role, tenant, local Organization, SATUSEHAT Organization ID, FHIR resource ID, approval ID, exact payload hash and idempotency key.
6. API Gateway `POST /patient-submit` invokes the Lambda Authorizer and then the Patient Bridge.
7. The Authorizer verifies the Supabase bearer token, active membership, allowed role and active tenant. It returns trusted user/tenant/role context.
8. The Bridge independently verifies the signed assertion, matches it to the API Gateway authorizer context and facility header, recomputes the Patient payload hash, and compares the AWS credential fingerprint with the fingerprint of the connection credentials used by Supabase preflight. It rejects missing, expired, altered, or mismatched assertions/credentials before making an outbound request.
9. Only then does the Bridge retrieve the tenant-specific Sandbox secret, obtain an OAuth2 token and POST the approved FHIR R4 Patient.
10. The Edge Function persists the actual upstream status, minimized response/IHS number, resource status and audit. An unknown network outcome must be reconciled; never automatically retry.

The assertion is a server-to-server authorization proof, not a substitute for the Edge Function's database checks. It is never sent to the browser and must never be logged.

## Lambda Authorizer configuration

- HTTP API REQUEST Lambda authorizer; set its Lambda timeout high enough for the three sequential Supabase Auth/PostgREST checks (the deployed 10-second timeout must be reviewed against the four-second per-request timeout).
- Payload format: `2.0`; simple responses enabled.
- Identity sources: `$request.header.Authorization` and `$request.header.x-satucore-tenant-id`.
- Result TTL: `0` (no cross-tenant or stale membership cache).
- Environment: `SUPABASE_URL`, `SUPABASE_ANON_KEY`.
- Fail closed for missing headers, invalid token, missing/inactive membership, inactive tenant, role mismatch, Auth/PostgREST errors.
- The Authorizer context is passed to the bridge as `requestContext.authorizer.lambda`.

## Patient Bridge Lambda configuration

- Runtime: Python 3.12+; handler: `patient_bridge.lambda_handler`; timeout: at least 30 seconds.
- Timeout: at least 30 seconds (the currently inspected deployed function had a 10-second timeout; this must be corrected before API integration).
- Environment:
  - `ORGANIZATION_SECRET_MAP`: JSON mapping each local SATUCORE Organization UUID to the corresponding facility's Secrets Manager secret ARN or name. This selects credentials by the Patient's verified facility, not merely by tenant.
  - `BRIDGE_ASSERTION_SECRET_ARN`: exact Secrets Manager ARN/name containing the shared assertion secret as a plain SecretString.
  - Optional `SATUSEHAT_CLIENT_ID_KEY` and `SATUSEHAT_CLIENT_SECRET_KEY` if the tenant secret JSON uses non-default property names.
- The selected facility credential JSON contains `client_id` and `client_secret` (or the configured property names). The mapping is keyed by local Organization UUID so one tenant can safely operate multiple facilities with separate SATUSEHAT credentials. The Edge Function signs a SHA-256 fingerprint of its configured connection credentials; the Bridge verifies the selected AWS secret has the same fingerprint before requesting OAuth.
- Execution role: `SATUCORE-SATUSEHAT-PatientBridgeRole`. It needs `secretsmanager:GetSecretValue` only for the two configured tenant Sandbox secrets and the dedicated bridge-assertion secret, plus the existing scoped CloudWatch Logs permissions. Do not grant broad Secrets Manager access.
- The Authorizer role must not receive SATUSEHAT credentials or the assertion secret.
- Do not add a Supabase service-role key or AWS access keys to the browser or Patient Bridge.
- Fixed SATUSEHAT Sandbox OAuth and FHIR endpoints; no caller-controlled URL.
- Never log the bearer token, assertion, secret, Patient payload, NIK or upstream raw response body.

## Shared assertion secret

Generate a random secret of at least 32 bytes using an approved secret manager/password generator. Store the same value in:
- AWS Secrets Manager as the dedicated bridge assertion SecretString.
- Supabase Edge Function secret `SATUSEHAT_BRIDGE_ASSERTION_SECRET`.

Configure `BRIDGE_ASSERTION_SECRET_ARN` on the Patient Bridge Lambda. Grant its execution role `secretsmanager:GetSecretValue` on that exact secret ARN only.

Do not put this value in GitHub, source files, frontend variables, screenshots, test fixtures, or logs. Rotate both copies together. A missing or invalid secret must fail closed.

## Supabase Edge Function configuration

Set the following server-side Edge Function secrets only after the AWS route and assertion secret are configured:

- `SATUSEHAT_AWS_PATIENT_BRIDGE_URL` — exact API Gateway `/patient-submit` URL.
- `SATUSEHAT_BRIDGE_ASSERTION_SECRET` — same secret stored in AWS Secrets Manager.
- `SATUSEHAT_VERIFIED_FACILITY_SCOPES` — backend-controlled JSON allowlist of tenant UUIDs to verified SATUSEHAT Organization IDs.
- Tenant-specific credential references already recorded in `satusehat_connections` must resolve to the intended Edge Function secrets for the preflight and AWS tenant-secret mapping.

Never set these in Vite/browser environment variables.

## AWS facility preflight (read-only; separate from Patient submission)

The branch adds:
- `aws/lambda/satusehat-patient-bridge/facility_preflight.py` as a separate Lambda handler (`facility_preflight.lambda_handler`).
- `supabase/functions/satusehat-aws-facility-preflight` as the authenticated Supabase transaction/configuration authority.
- A dedicated API Gateway `POST /facility-preflight` route, protected by the tenant-aware Lambda REQUEST authorizer.

The Edge Function requires an explicit `tenant_id` and local `organization_id`. It checks the active tenant, an active `tenant_admin`, `clinic_admin` or `data_manager` membership, the active facility, exactly one Sandbox connection, and the connection's credential references. It signs a 60-second assertion binding the user, tenant, local Organization, SATUSEHAT Organization ID and SHA-256 credential fingerprint.

The AWS handler independently checks the authorizer context and assertion, resolves credentials only by the local Organization UUID, compares the credential fingerprint, then:
1. Requests Sandbox OAuth using the official `client_credentials` form.
2. Reads `GET /fhir-r4/v1/metadata` and requires a FHIR R4 `CapabilityStatement` with version `4.0.1`.
3. Reads `GET /fhir-r4/v1/Organization/{id}` and requires the returned resource ID to equal the signed SATUSEHAT Organization ID.

The Edge Function verifies the complete response binding before marking only that facility's `satusehat_connections` row as `tested` and recording an audit event. A failed or mismatched preflight sets that connection to `error`. The operation never accepts a Patient resource and never performs a Patient POST. A preflight success does not by itself authorize a Patient submission; the existing approval, facility allowlist, and idempotency gates remain mandatory.

Required Supabase Edge Function secrets:
- `SATUSEHAT_AWS_FACILITY_PREFLIGHT_URL` — exact API Gateway `/facility-preflight` URL.
- `SATUSEHAT_BRIDGE_ASSERTION_SECRET` — same high-entropy secret as the AWS Secrets Manager assertion secret.
- Existing facility-specific connection credential references.

Create a dedicated Lambda function using handler `facility_preflight.lambda_handler`, package this module with `patient_bridge.py`, configure the assertion-secret ARN and organization-to-secret map, and give its role only the exact facility Sandbox secret ARNs and assertion secret ARN. Set timeout to at least 30 seconds. Do not attach Patient submission permissions to this route.

## API Gateway

- Add a separate `POST /patient-submit` route; do not alter the existing `POST /connectivity-test` route.
- Attach the REQUEST Lambda Authorizer with payload format 2.0 and simple responses enabled.
- Configure the Lambda proxy integration with payload format 2.0 and a 30-second integration timeout.
- Grant API Gateway invoke permission only to the Authorizer and Bridge functions for this API and authorizer/route.
- Ensure the API stage deployment includes the new route and authorizer.
- Do not log request bodies, Authorization headers, assertion headers or patient data in access logs.

## Current deployment blockers (must be resolved before enabling writes)

- The deployed Patient Bridge source was a placeholder at the time of inspection; the reviewed branch source is not proof of deployment.
- The deployed Patient Bridge had a 10-second timeout and no environment variables.
- The Authorizer source currently deployed in AWS (the version reviewed from the console) does not check tenant status. The PR branch `authorizer.py` adds the active-tenant check, but that code is not deployed yet.
- API Gateway currently exposes only `POST /connectivity-test` with `AWS_IAM`; no Patient route or Lambda Authorizer is configured.
- The Patient Bridge role needs the exact assertion-secret permission.
- The shared assertion secret has not been provisioned/configured.
- Facility-scope allowlist and real Sandbox credentials/Organization authorization must be confirmed before a real Sandbox write.

## Safety, tests and rollback

- Synthetic Patient data only.
- Test missing/invalid/expired assertion, tenant mismatch, role mismatch, facility mismatch, altered payload hash, inactive tenant, missing credentials, OAuth failure, FHIR rejection, successful 201 response, 2xx without a verifiable Patient ID, 5xx response and ambiguous network failure.
- No automatic retries after an ambiguous Patient POST. Reconcile against SATUSEHAT before retrying.
- A successful OAuth/metadata probe is not proof of Patient create integration.
- Rollback: disable/remove only the new `POST /patient-submit` route and restore the previous Edge Function source; preserve the existing connectivity route and probe.
