# SATUSEHAT Patient GET through the existing AWS MPI bridge

## Decision — reuse the deployed AWS pass-through

The uploaded source snapshot from 2026-12-29 (project file `Pasted text(20261229-082015).txt`) contains an existing `patient_get` operation inside the deployed MPI bridge handler. It validates the same bridge issuer/audience used by MPI lookup, requires `purpose=patient_get` and `ihs_hash`, consumes the existing MPI replay table, obtains the selected facility's Sandbox credentials, and calls the SATUSEHAT Patient detail URL.

The existing API Gateway route is `POST /mpi-lookup` and is already integrated with `satucore-satusehat-mpi-bridge`. Therefore:
- Use the existing API Gateway `/mpi-lookup` route for both signed operations.
- Do not create `/patient-get`.
- Do not deploy another Patient GET Lambda.
- Do not alter the existing MPI Lambda or authorizer.
- Preserve the shared bridge secret and replay table already used by the deployed MPI operation.

The earlier conclusion that the live bridge lacked `patient_get` was incorrect; this document supersedes it.

## Exact deployed handler contract for Patient GET

Request:
- HTTP: `POST /mpi-lookup`
- Headers: `Authorization: Bearer <Supabase JWT>`, `X-Satucore-Local-Organization-Id`, `X-Satucore-Organization-Id`, `X-Satucore-Bridge-Assertion`
- JSON body, exact keys: `operation`, `patient_id`, `ihs_number`
- `operation=patient_get`
- `ihs_number` format accepted by the handler: `P[0-9]{11}`

Assertion:
- HS256
- `iss=satucore-mpi-lookup`
- `aud=satucore-mpi-lookup-bridge`
- `purpose=patient_get`
- Claims: `sub`, `tenant_id`, `role`, `organization_id`, `satusehat_organization_id`, `patient_id`, `ihs_hash`, `credential_fingerprint`, `jti`, `iat`, `exp`
- IHS hash: lowercase SHA-256 hex of the exact IHS value.
- Credential fingerprint: lowercase SHA-256 hex of `client_id + ":" + client_secret`.
- One-time JTI is consumed in the existing `MPI_REPLAY_TABLE`.

Success response:
- Found: `success=true`, `outcome=match_found`, `match_count=1`, `patient`.
- Not found: `success=true`, `outcome=not_found`, `match_count=0`, `patient=null`.
- The bridge's minimized patient shape is `id`, `active`, `name` (array of official name strings), `birthDate`, `gender`, `lastUpdated`.

## SATUSEHAT endpoint note

The deployed bridge currently performs `GET {FHIR_PATIENT_URL}/{IHS}`, where `FHIR_PATIENT_URL=https://api-satusehat-stg.dto.kemkes.go.id/fhir-r4/v1/Patient`. The uploaded MPI v2.1 guide and current SATUSEHAT implementation guide show IHS-number search/detail examples, while the Patient API catalogue's detail section describes the path parameter as UUID. Keep this as an explicit Sandbox contract verification gate: do not change the live endpoint behavior without a controlled test and confirmed applicable official specification. The handler validates returned Patient resourceType and exact resource ID against the requested IHS.

## Supabase adapter

`supabase/functions/satusehat-patient-verify/index.ts` must:
- Read the existing endpoint from `SATUSEHAT_AWS_MPI_LOOKUP_URL`; pin host to `vpwt4mhknc.execute-api.ap-southeast-3.amazonaws.com` and path to `/mpi-lookup`.
- Use the existing `SATUSEHAT_MPI_BRIDGE_ASSERTION_SECRET` secret. Do not create a separate Patient GET secret.
- Sign the deployed issuer/audience above, with `purpose=patient_get`.
- Send the exact request body and headers above.
- Accept only the exact found/not-found response contracts; require `match_count=1` for found and `match_count=0` with null patient for not-found.
- Keep user JWT verification enabled and server-side tenant membership, patient/facility ownership and active Sandbox connection checks.
- Never expose IHS in logs or diagnostic metadata.
- Perform deterministic comparison and audit only; no Patient write or IHS link.

## Non-deployment note

The experimental files in `aws/patient-get-bridge/` were created before the deployed MPI handler's Patient GET operation was correctly identified. They are **not** the deployment target and must not be packaged, deployed, or provisioned as another Lambda. They are retained in this draft branch for traceability pending an approved cleanup decision.

## Verification and release gates

1. Run Python contract tests against a copy of the exact deployed MPI handler and synthetic fixtures, including both `mpi_lookup` and `patient_get` assertion purposes.
2. Add/execute Supabase adapter contract tests for issuer, audience, endpoint path, body, response outcomes, tenant mismatch, replay and malformed payload.
3. Confirm existing API Gateway route's authorizer context and Lambda integration are unchanged.
4. Confirm Supabase function JWT verification remains true.
5. Deploy no AWS or Supabase changes until tests pass and the user approves.
6. Run one authorized synthetic Sandbox Patient GET; verify provider status, response, tenant audit and no IHS persistence.
7. Keep PR Draft until the end-to-end evidence is reviewed.

## Change boundary

This correction only aligns the Supabase adapter and documentation to the existing deployed AWS MPI bridge. It does not require an AWS route, Lambda, IAM, DynamoDB table, secret, or stage change. No AWS or Supabase deployment was performed by this correction.
