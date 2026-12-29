# SATUSEHAT MPI Lookup — AWS Integration Bridge

## Mandatory topology

All SATUSEHAT traffic is initiated by AWS only:

`SATUCORE Frontend → Supabase Edge Function → AWS API Gateway → AWS Lambda → SATUSEHAT Sandbox`

Responses return through the same path. The browser and Supabase do not call SATUSEHAT OAuth or FHIR endpoints directly.

## Implementation in this branch

- `supabase/functions/satusehat-mpi-lookup/index.ts` retains Supabase Auth, active tenant membership, Patient ownership, NIK validation, facility scope, audit persistence and human confirmation through `confirm_satusehat_patient_ihs`.
- The Edge Function signs a 60-second HS256 bridge assertion bound to the authenticated user, tenant, role, local facility, SATUSEHAT Organization ID, Patient ID, NIK SHA-256 digest, credential fingerprint and a fresh UUID `jti`. The Lambda verifies the claim and consumes it using a DynamoDB conditional `PutItem`; duplicate use returns HTTP 409. DynamoDB TTL is cleanup only and is not relied on for replay enforcement.
- The NIK is sent only in the HTTPS request body to AWS. It is not included in the assertion, URL, logs or audit metadata.
- `aws/lambda/satusehat-mpi-bridge/mpi_lookup.py` verifies the assertion and API Gateway authorizer context, verifies the NIK digest and credential fingerprint against AWS Secrets Manager, obtains OAuth and performs the MPI Patient search.
- AWS returns only the match count and official IHS identifier values needed for deterministic classification. It does not return or log the raw Patient Bundle.
- Supabase retains the existing `not_found`, `manual_review`, `match_found` and human-confirmation behavior. No automatic identity linking is introduced.

## Observed AWS route (read-only inspection, 29 December 2026)

The existing AWS environment in `ap-southeast-3` was inspected before this branch change. API Gateway HTTP API `vpwt4mhknc`, stage `$default`, already has `POST /mpi-lookup` with the dedicated Lambda authorizer `satucore-satusehat-mpi-authorizer` and integration `satucore-satusehat-mpi-bridge`. The authorizer and integration permissions were present. The bridge Lambda is Python 3.13, 30-second timeout, 512 MB memory. This confirms route configuration exists; it does not prove its deployed package matches this branch source.

The branch adds `aws/mpi-replay-store.yaml` to provision the one-time assertion table and attach a managed policy granting only `dynamodb:PutItem` on that table. This template is not deployed. It expects the existing role `SATUCORE-SATUSEHAT-MPIBridgeRole` unless the parameter is overridden.

## Existing AWS route details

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
- Memory: 512 MB (observed live configuration)

Required Lambda environment variables:

- `BRIDGE_ASSERTION_SECRET_ARN`: ARN of the shared bridge assertion secret (minimum 32 UTF-8 bytes)
- `MPI_REPLAY_TABLE`: `satucore-satusehat-mpi-bridge-replay` (required after the replay-store stack is deployed)
- `ORGANIZATION_SECRET_MAP`: JSON map of local Organization UUID to its Secrets Manager secret ARN
- `SATUSEHAT_CLIENT_ID_KEY` and `SATUSEHAT_CLIENT_SECRET_KEY` only if the secret JSON uses non-default field names

Required IAM permissions: `secretsmanager:GetSecretValue` for only the assertion secret and facility credential secrets referenced by this Lambda, plus `dynamodb:PutItem` for only the replay table ARN. The CloudFormation template adds the latter as a separate managed policy. No wildcard secret or DynamoDB access.

The dedicated MPI authorizer must supply `tenant_id`, `user_id` and `role` in `requestContext.authorizer.lambda`. Do not reuse the existing facility-preflight authorizer without reconciling its narrower role allowlist.

## Supabase Edge Function configuration

Set these secrets in the SATUCORE Supabase project:

- `SATUSEHAT_AWS_MPI_LOOKUP_URL=https://vpwt4mhknc.execute-api.ap-southeast-3.amazonaws.com/mpi-lookup`
- `SATUSEHAT_BRIDGE_ASSERTION_SECRET`: exactly the same high-entropy secret stored in AWS Secrets Manager

The Edge Function still needs its existing facility credential references to calculate a fingerprint. Credential values are never sent to AWS; AWS resolves its own copy from Secrets Manager and compares the fingerprint.

## Verification and release gates

1. Deploy `aws/mpi-replay-store.yaml` after review; verify the table, TTL setting and scoped role policy. Set `MPI_REPLAY_TABLE` on the bridge Lambda.
2. Deploy the branch Lambda package only after the replay store and IAM permission are verified.
3. Retain the existing API Gateway route and tenant authorizer; do not expose a public unauthenticated route.
4. Configure the two Supabase secrets above.
5. Deploy the Edge Function only after the route, replay store and secrets are ready.
6. Test wrong tenant/user/role/purpose, expired/replayed assertion, wrong facility, NIK digest mismatch, credential fingerprint mismatch, OAuth errors, oversized/malformed Bundle, invalid IHS values, zero/one/multiple matches and network failures.
7. Verify a synthetic Patient lookup end-to-end and confirm audit records contain no NIK, token, assertion or raw Patient data.
8. Verify human confirmation persists only the uniquely re-queried IHS number through the existing atomic RPC.

## Current status

Proposed implementation is isolated in `feat/mpi-aws-egress-minimal` for review. This is not a deployed integration. The live API Gateway route, Lambda package, IAM permissions, DynamoDB resources and Supabase secrets are not changed by this PR. The new replay table must be provisioned and the Lambda environment variable set before deploying the hardened Lambda; otherwise the bridge fails closed. The existing Lambda deployment does not yet enforce this branch replay logic. Do not report Priority 2 as passed until the deployed AWS-mediated lookup returns a verified result and human confirmation/audit are tested.
