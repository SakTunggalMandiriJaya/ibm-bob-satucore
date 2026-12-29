# AWS Patient GET route — deployment gate

Status: implementation specification only. This file does not create or deploy an AWS route.

## Verified current API

- API: `satucore-satusehat-sandbox-api`
- API ID: `vpwt4mhknc`
- Region: `ap-southeast-3`
- Endpoint: `https://vpwt4mhknc.execute-api.ap-southeast-3.amazonaws.com`
- Stage: `$default`, `AutoDeploy=false`
- Existing authorizer: `xn7866` (`satucore-satusehat-mpi-authorizer`)
- Existing live bridge: `satucore-satusehat-mpi-bridge`
- Existing route `POST /mpi-lookup` uses the authorizer and live bridge.
- No `POST /patient-get` route existed at inspection time.

## Required route

Create a new HTTP API route:

- Route key: `POST /patient-get`
- Authorization type: `CUSTOM`
- Authorizer ID: `xn7866`
- Integration: AWS_PROXY to the existing live bridge Lambda:
  `arn:aws:lambda:ap-southeast-3:776217095312:function:satucore-satusehat-mpi-bridge`

The reviewed bridge handler supports `operation=patient_get` with the signed assertion purpose `patient_get` and an `ihs_hash` claim. The route must not target the isolated test Lambda, which contains synthetic placeholder facility credentials.

## Deployment prerequisites

Before applying this route, verify again that the live Lambda package still contains the Patient GET operation and that the authorizer passes the expected `tenant_id`, `user_id`, and `role` in `requestContext.authorizer.lambda`.

Check the live Lambda resource policy. Add a narrowly scoped API Gateway invoke permission only if no equivalent permission already exists. Do not broaden an existing permission.

After route creation, create a new deployment for the non-auto-deploy `$default` stage. Preserve the current deployment ID for rollback.

## Request contract

Headers:
- `Authorization: Bearer <Supabase user access token>`
- `X-Satucore-Tenant-Id`
- `X-Satucore-Local-Organization-Id`
- `X-Satucore-Organization-Id`
- `X-Satucore-Bridge-Assertion`

JSON body:
```json
{
  "operation": "patient_get",
  "patient_id": "<local SATUCORE patient UUID>",
  "ihs_number": "<existing IHS number>"
}
```

The bridge must validate the JWT assertion, tenant/user/role/facility context, credential fingerprint, IHS hash, and one-time JTI before OAuth or FHIR calls.

## No direct SATUSEHAT calls

Supabase Edge Functions must call only the pinned AWS API Gateway hostname. They must not request SATUSEHAT OAuth tokens or call SATUSEHAT FHIR endpoints directly.

## Deployment is not authorized by this document

No API Gateway route, Lambda permission, stage deployment, Supabase secret, or Edge Function deployment is performed by adding this file. Those are separate release actions requiring review and explicit authorization.

## Additional live inspection — 2026-12-29

The existing preflight route is confirmed live; it is not missing:

- Route: `POST /facility-preflight`, RouteId `0rezlyj`
- IntegrationId: `9yv1by2`, AWS_PROXY, payload format 2.0
- Lambda: `satucore-satusehat-facility-preflight`
- Lambda runtime/handler: Python 3.13, `facility_preflight.lambda_handler`
- Live code SHA-256 (base64): `xpD3FAmRH2Pv3wowFbpToQ219WQ6Y4+yOCuT3kzNNRI=`
- Last modified: `2026-12-08T17:17:40Z`
- Authorizer: `satucore-facility-preflight-authorizer`, ID `mlohtd`, REQUEST authorizer, TTL 0
- Authorizer identity sources: `Authorization` and `X-SATUCORE-Tenant-Id`
- Lambda role: `SATUCORE-SATUSEHAT-FacilityPreflightRole`
- Runtime environment variable names: `BRIDGE_ASSERTION_SECRET_ARN`, `ORGANIZATION_SECRET_MAP` (values intentionally not read)
- Role policy grants Secrets Manager read only for Tenant A/Tenant B Sandbox secrets and the facility-preflight assertion secret; CloudWatch log write is scoped to this function.
- Existing Lambda invoke permission is scoped to this API's `POST/facility-preflight` route.

The latest visible preflight Lambda log stream on 2026-12-29 contains only INIT/START/END/REPORT records and a successful runtime completion. It does not prove the SATUSEHAT OAuth/FHIR result.

## Repository/deployment drift confirmed

The current `main` source of `supabase/functions/satusehat-connectivity-test/index.ts` performs OAuth and FHIR calls directly from the Edge Function. The existing AWS preflight route is separate and has its own authorizer, assertion secret and Lambda. The source tree contains no corresponding preflight Lambda source file.

The live Lambda deployment package is not readable through the connected AWS role's S3 access (GetObject returned AccessDenied). Therefore its signed assertion contract, request body contract, exact response shape, and provider-call implementation cannot be independently verified from the package. Do not guess those contracts or change the live Lambda.

## Required implementation sequence

1. Obtain the exact source package or its reviewed source repository/commit for `satucore-satusehat-facility-preflight` and its authorizer.
2. Verify the JWT/assertion claims, tenant-to-secret mapping, request body, output schema, logging redaction, SATUSEHAT OAuth/FHIR paths and failure behavior.
3. Add an authenticated Supabase Edge Function adapter that forwards the verified user JWT and signed bridge assertion to the existing `POST /facility-preflight` route. Keep tenant/facility membership checks server-side and preserve `verify_jwt=true`.
4. Add integration tests for missing/invalid JWT, cross-tenant request, facility mismatch, bad assertion, timeout, upstream errors, and success with synthetic Sandbox fixtures.
5. Deploy only after the contract and tests are reviewed. Do not change API Gateway routes or the live preflight Lambda; they already exist.

## Contract reconciliation — uploaded AWS packages reviewed

The two packages supplied on 2026-12-29 are specifically:

- `satucore-satusehat-facility-preflight.zip`: contains `facility_preflight.py` and `patient_bridge.py`. The first implements the existing `POST /facility-preflight` contract. The companion `patient_bridge.py` implements the Patient submission bridge contract (approved FHIR Patient POST), not the MPI bridge's `patient_get` operation.
- `satucore-satusehat-facility-preflight-authorizer.zip`: contains the authorizer for the facility-preflight route. It authenticates the Supabase user and checks active tenant membership/tenant status for that route.

These packages are **not** the deployment package for `satucore-satusehat-mpi-bridge` and must not be used to define its `patient_get` assertion or response contract. The facility-preflight authorizer is also not interchangeable with the MPI bridge authorizer.

Accordingly, the Patient GET adapter's existing assertion claims and response validation remain unverified against the currently deployed MPI bridge until that exact Lambda package (or the exact reviewed source commit) is inspected. Do not deploy the Patient GET adapter or create its route on the basis of the facility-preflight ZIPs.

A separate source defect was corrected in `satusehat-patient-verify/index.ts`: whitespace normalization now uses the whitespace character class rather than matching a literal backslash followed by `s`. This is a local comparison correctness fix only; it does not resolve the AWS bridge contract gate.

## Exact remaining evidence required

Retrieve the deployment package for Lambda `satucore-satusehat-mpi-bridge` (not the facility-preflight function) and inspect its `lambda_function.py` for:
- `patient_get` operation dispatch;
- exact required assertion issuer, audience, purpose and claim names;
- exact request headers and JSON body;
- IHS hash and replay/JTI enforcement;
- exact success/not-found/error response schemas and demographic fields.

Then align `satusehat-patient-verify/index.ts` to those exact contracts and add contract tests using sanitized synthetic fixtures before creating/deploying `POST /patient-get`.

## Exact live MPI bridge package inspection — 2026-12-29

The user supplied the deployment ZIP for `satucore-satusehat-mpi-bridge`. Its SHA-256 is:

`74685af2e27f1f9b5def740345788183e77eeb11bd54d85489ae78e487cbbbe`

Package contains only `lambda_function.py` (14,441 bytes). Inspection establishes the deployed handler accepts **only**:

- JSON keys exactly `operation`, `patient_id`, `nik`;
- `operation == "mpi_lookup"`;
- signed assertion claims including `iss=satucore-mpi-lookup`, `aud=satucore-mpi-lookup-bridge`, `purpose=mpi_lookup`, `patient_id`, `nik_hash`, `credential_fingerprint`, and one-time `jti`;
- headers `x-satucore-local-organization-id`, `x-satucore-organization-id`, and `x-satucore-bridge-assertion`, alongside authorizer-injected tenant/user/role context.

It then obtains Sandbox OAuth credentials and performs the MPI Patient search by NIK. The success response is `success`, `stage`, tenant/facility identifiers, `match_count`, and `ihs_numbers`.

**There is no `patient_get` operation, no `ihs_number` request field, no `ihs_hash` assertion claim, and no Patient resource response in this package.** This is direct source evidence, not an inference. The existing MPI route must remain an MPI lookup route; do not send Patient GET requests to it or change its contract.

Therefore the Patient verification Edge Function currently describes a future capability only. Its `POST /patient-get` endpoint, `purpose=patient_get` assertion, `ihs_hash` claim and expected `patient` response cannot work against the inspected deployed Lambda. Keep the PR Draft and do not deploy the Edge Function, create the route, or set its secrets until a separate AWS Patient GET operation and route are implemented, tested and deployed under an explicitly reviewed contract.

The earlier claim that the deployed MPI bridge already supported `patient_get` was incorrect and is superseded by this package inspection.
