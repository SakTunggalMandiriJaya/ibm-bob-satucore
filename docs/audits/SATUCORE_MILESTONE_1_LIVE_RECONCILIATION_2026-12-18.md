# SATUCORE Milestone 1 — Live Integration Reconciliation

**Date:** 18 December 2026  
**Repository:** `SakTunggalMandiriJaya/ibm-bob-satucore`  
**Baseline branch:** `main`  
**Recovery branch:** `recovery/deployed-patient-bridge-20261218`  
**Scope:** Read-only live AWS/Supabase inspection and GitHub source recovery. No infrastructure changes, database mutations, deployments, or SATUSEHAT requests.

## Executive status

Milestone 1 is **not accepted**. The Patient bridge source has been recovered into this branch and a source-level IHS URI correction plus regression tests have been prepared. The deployed AWS Lambda has not been changed. The deployed MPI Lambda source could not be recovered through the available AWS permissions; its code package is served from an AWS-managed snapshot location for which S3 listing returned AccessDenied.

## Verified findings

### 1. Patient bridge source recovery and correction

- Recovered deployed `patient_create.py` from the AWS Lambda deployment artifact dated 11 December 2026.
- Recovery commit: `d8756d3fa917bd8fda7a85791349a8184ca41564`.
- Recovered source SHA-256: `3d25ca496154ed1954115f638f0838c0410d5510ab6d5918b393ee97028635cc`.
- Replaced the legacy IHS identifier system `https://fhir.kemkes.go.id/id/ihs-number` with `https://fhir.kemkes.go.id/id/patient-ihs-number` in the recovery branch only.
- Added `test_patient_create.py` tests for correct URI extraction, legacy URI rejection, and NIK mismatch.
- Latest branch commit at report time: `2692ce370a6976e18fecbbbe2a1c92c8d237598d`.
- GitHub read-back confirmed the corrected constant and all three test cases.
- Tests have not been executed. No AWS deployment occurred.

### 2. Live MPI Edge Function

Supabase project `vffribtxjxzkydfwrqre` reports `satusehat-mpi-lookup` version 12.

The deployed source:
- Reads the legacy IHS URI in both `MPI_IHS_SYSTEM` and `IHS_SYSTEM`.
- Uses environment variable name `SATUSEHAT_MPI_BRIDGE_ASSERTION_SECRET`.
- Requires a configured HTTPS bridge URL ending in `/mpi-lookup`.
- Authenticates the user, checks active tenant membership and permitted role, verifies tenant-scoped Patient and NIK, checks Sandbox connection and facility preflight state, and signs a short-lived bridge assertion.
- Forwards the original Supabase bearer token and tenant/facility context to API Gateway.
- Performs an explicit match confirmation against the current MPI result.

The live Supabase function source and candidate GitHub sources are not yet reconciled. The docs in the candidate MPI branch specify a different assertion-secret variable name (`SATUSEHAT_BRIDGE_ASSERTION_SECRET`); this is a documentation/source mismatch. The actual configured secret names and presence could not be independently enumerated using the connected Supabase tools. Secret values were not read.

### 3. Candidate MPI bridge and authorizer source

The available GitHub candidate branch `feat/mpi-aws-egress-minimal` contains:
- `aws/lambda/satusehat-mpi-bridge/mpi_lookup.py`
- `aws/lambda/satusehat-mpi-authorizer/authorizer.py`
- unit test files for both.

The candidate MPI bridge source also extracts the legacy IHS URI. This is a candidate branch finding, **not proof of the exact live Lambda source**.

The candidate authorizer:
- Fails closed when Authorization or tenant header is absent.
- Validates the bearer token through Supabase Auth.
- Requires exactly one active membership for the supplied tenant/user.
- Checks the tenant itself is active.
- Restricts membership to `tenant_admin`, `clinic_admin`, `data_manager`, `clinician`, or `reviewer`.
- Does not log bearer tokens, NIKs, identifiers, response bodies or clinical data.

The live authorizer's exact deployed source has not been recovered, so equivalence with this candidate remains unverified.

### 4. Live API Gateway routing and authorization

Live HTTP API: `satucore-satusehat-sandbox-api` in `ap-southeast-3`.

Verified routes:
- `POST /facility-preflight` → Facility Preflight Lambda; custom facility-preflight authorizer.
- `POST /mpi-lookup` → MPI Bridge Lambda; MPI authorizer.
- `POST /patient-create` → Patient Create Bridge Lambda; the same MPI authorizer as the MPI route.
- `POST /connectivity-test` → Sandbox probe Lambda; AWS IAM authorization.

All four route integrations are Lambda proxy integrations. API Gateway resource policies restrict invocation to the expected API route or authorizer ARN.

**Important:** the Patient route shares the MPI authorizer. The recovered Patient bridge independently checks its signed assertion role against `tenant_admin`, `clinic_admin`, `data_manager`, and `submitter`; therefore the downstream bridge rejects roles outside that set. Nevertheless, a dedicated Patient authorizer or route-specific role policy would reduce unnecessary authorization ambiguity. This is a hardening recommendation, not evidence of a demonstrated bypass.

### 5. AWS deployment and rollback configuration

- API Gateway `$default` stage has `AutoDeploy=false`.
- Current deployment ID: `enup7c`, created 10 December 2026.
- Stage access logs capture request ID, route key, status, integration status/error, latency, response length and request time. The configured format does not intentionally include request bodies or authorization headers.
- The Patient Lambda was updated 11 December 2026; the API integration targets the unqualified Lambda function ARN.
- No Lambda aliases exist for the inspected bridge or authorizer functions. Rollback cannot be performed by moving an alias. A controlled rollback would require restoring the prior deployment artifact or changing the integration to a known published version and then managing API deployment as a separate approved change.

### 6. IAM and invocation permissions

- MPI bridge execution role has inline permissions to read its dedicated bridge assertion secret and tenant Sandbox credentials, and write its own CloudWatch log group.
- MPI authorizer execution role has CloudWatch logging permissions and no attached managed policies. Its candidate implementation calls Supabase Auth/REST using configured Supabase URL and anon key.
- Patient bridge role has secret-read permissions scoped to its bridge assertion secret and tenant Sandbox credentials, plus CloudWatch logging permissions.
- Facility preflight and its authorizer use separate execution roles.
- No attached managed IAM policies were found on the inspected roles.
- Lambda resource policies restrict API Gateway invocation to the corresponding API route/authorizer source ARN.

This is a read of role inline policies and Lambda resource policies, not a full effective-permissions analysis. Permissions boundaries, SCPs, KMS key policies and all secret resource policies were not fully evaluated.

## Blockers and required work

| Priority | Item | Status |
|---|---|---|
| P0 | Recover exact deployed MPI Lambda source | Blocked by access to AWS-managed Lambda code snapshot; S3 ListObjects returned AccessDenied |
| P0 | Reconcile live MPI Edge Function v12 and AWS MPI bridge IHS URI | Open; both accessible sources show legacy URI, but AWS live source remains unverified |
| P0 | Verify configured Supabase MPI assertion secret name/presence without reading value | Blocked; connected Supabase tools expose no secret-name listing |
| P1 | Recover exact live MPI authorizer source and compare to candidate | Open |
| P1 | Reconcile deployed facility-preflight source and authorization chain | Open |
| P1 | Verify approval provenance end-to-end from database approval through signed assertion | Partially verified in Supabase Patient submit and DB controls; end-to-end live assertion chain not proven |
| P1 | Execute Patient and MPI unit tests in a reproducible runtime | Not run |
| P1 | Verify route-level authorization tests and sandbox integration tests | Not run |
| P1 | Complete rollback rehearsal plan using actual retained deployment artifacts | Plan only; not executed |
| P2 | Review secret resource policies, KMS policies, SCPs and effective permissions | Partial |

## Safety and change record

- GitHub `main` unchanged.
- Recovery branch only: source snapshot, URI correction, tests and this report.
- Supabase unchanged.
- AWS Lambda, IAM, API Gateway and Secrets Manager unchanged.
- No secret values retrieved.
- No patient identifiers or real NIK used.
- No SATUSEHAT API request or submission made.
- No production connection or submission made.

## Acceptance decision

**Milestone 1 remains OPEN / NOT ACCEPTED.**

Acceptance requires exact deployed MPI and authorizer source recovery or a documented, independently verifiable source-of-truth path; resolution of the MPI identifier URI and configuration mismatch; end-to-end approval/tenant/facility authorization evidence; executable tests; and a verified Sandbox-only readiness path. No production access is in scope.
