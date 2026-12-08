# SATUSEHAT MPI Lookup — AWS Integration Bridge

## Mandatory topology

All SATUSEHAT traffic is initiated by AWS only:

`SATUCORE Frontend → Supabase Edge Function → AWS API Gateway → AWS Lambda → SATUSEHAT Sandbox`

Responses return through the same path. The browser and Supabase do not call SATUSEHAT OAuth or FHIR endpoints directly.

## Implementation in this branch

- `supabase/functions/satusehat-mpi-lookup/index.ts` retains Supabase Auth, active tenant membership, Patient ownership, NIK validation, facility scope, audit persistence and human confirmation through `confirm_satusehat_patient_ihs`.
- The Edge Function signs a 60-second HS256 bridge assertion bound to the authenticated user, tenant, role, local facility, SATUSEHAT Organization ID, Patient ID, NIK SHA-256 digest and credential fingerprint.
- The NIK is sent only in the HTTPS request body to AWS. It is not included in the assertion, URL, logs or audit metadata.
- `aws/lambda/satusehat-mpi-bridge/mpi_lookup.py` verifies the assertion and API Gateway authorizer context, verifies the NIK digest and credential fingerprint against AWS Secrets Manager, obtains OAuth and performs the MPI Patient search.
- AWS returns only the match count and official IHS identifier values needed for deterministic classification. It does not return or log the raw Patient Bundle.
- Supabase retains the existing `not_found`, `manual_review`, `match_found` and human-confirmation behavior. No automatic identity linking is introduced.

## AWS route required (not deployed by this change)

Create API Gateway HTTP API route:

- Method/path: `POST /mpi-lookup`
- Authorization: dedicated Lambda REQUEST authorizer, payload format 2.0 with simple responses enabled
- Authorizer source: `aws/lambda/satusehat-mpi-authorizer/authorizer.py`, handler `authorizer.lambda_handler`
- Authorizer environment: `SUPABASE_URL`, `SUPABASE_ANON_KEY`; execution role needs outbound access to Supabase Auth and REST APIs
- Authorizer allows the same MPI roles already enforced by Supabase and the confirmation RPC: `tenant_admin`, `clinic_admin`, `data_manager`, `clinician`, `reviewer`
- Integration: Lambda handler `mpi_lookup.lambda_handler`
- Lambda source: `aws/lambda/satusehat-mpi-bridge/`
- Runtime: Python 3.13 or currently approved runtime
- Timeout: 30 seconds
- Memory: 256 MB

Required Lambda environment variables:

- `BRIDGE_ASSERTION_SECRET_ARN`: ARN of the shared bridge assertion secret (minimum 32 UTF-8 bytes)
- `ORGANIZATION_SECRET_MAP`: JSON map of local Organization UUID to its Secrets Manager secret ARN
- `SATUSEHAT_CLIENT_ID_KEY` and `SATUSEHAT_CLIENT_SECRET_KEY` only if the secret JSON uses non-default field names

Required IAM permission: `secretsmanager:GetSecretValue` for only the assertion secret and facility credential secrets referenced by this Lambda. No wildcard secret access.

The dedicated MPI authorizer must supply `tenant_id`, `user_id` and `role` in `requestContext.authorizer.lambda`. Do not reuse the existing facility-preflight authorizer without reconciling its narrower role allowlist.

## Supabase Edge Function configuration

Set these secrets in the SATUCORE Supabase project:

- `SATUSEHAT_AWS_MPI_LOOKUP_URL=https://vpwt4mhknc.execute-api.ap-southeast-3.amazonaws.com/mpi-lookup`
- `SATUSEHAT_BRIDGE_ASSERTION_SECRET`: exactly the same high-entropy secret stored in AWS Secrets Manager

The Edge Function still needs its existing facility credential references to calculate a fingerprint. Credential values are never sent to AWS; AWS resolves its own copy from Secrets Manager and compares the fingerprint.

## Verification and release gates

1. Deploy Lambda and its narrowly scoped IAM role.
2. Add the API Gateway route with the existing tenant authorizer. Do not expose a public unauthenticated route.
3. Configure the two Supabase secrets above.
4. Deploy the Edge Function only after the route and secrets are ready.
5. Test wrong tenant/user/role/purpose, expired assertion, wrong facility, NIK digest mismatch, credential fingerprint mismatch, OAuth errors, malformed Bundle, zero/one/multiple matches and network failures.
6. Verify a synthetic Patient lookup end-to-end and confirm audit records contain no NIK, token, assertion or raw Patient data.
7. Verify human confirmation persists only the uniquely re-queried IHS number through the existing atomic RPC.

## Current status

Proposed implementation is isolated in `feat/mpi-aws-egress-minimal` for review. This is not a deployed integration. The live API Gateway route, Lambda, IAM permissions and Supabase secrets are not changed by this PR. Do not report Priority 2 as passed until the deployed AWS-mediated lookup returns a verified result and human confirmation/audit are tested.
