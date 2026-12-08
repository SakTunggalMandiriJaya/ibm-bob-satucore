# SATUSEHAT Patient, MPI and IHS Confirmation — End-to-End Sequence

## Mandatory network topology

All SATUSEHAT traffic is mediated by AWS:

`SATUCORE Frontend → Supabase → AWS API Gateway/Lambda → SATUSEHAT Sandbox`

Responses return through AWS to Supabase and then the frontend. Neither the browser nor Supabase Edge Functions call SATUSEHAT OAuth/FHIR endpoints directly.

## Authoritative identity semantics

The current official SATUSEHAT MPI Patient search response and Patient resource examples use:

`https://fhir.kemkes.go.id/id/ihs-number`

The same identifier system is used for the returned official IHS value. Do not invent or substitute a `patient-ihs-number` URI. The `{patient-ihs-number}` term in SATUSEHAT narrative documentation is a placeholder for the patient's IHS value, not a different identifier-system URI.

The NIK search identifier system is:

`https://fhir.kemkes.go.id/id/nik`

The local database should retain the source identifier, confirmed IHS value, verification status, tenant, Patient, facility and audit lineage.

## Required sequence

1. **Patient source and normalization**
   - Preserve original uploaded source values and lineage.
   - Validate the NIK format and map the source NIK to the SATUSEHAT identifier system.
   - Validate the SATUSEHAT minimum Patient data separately from local import requirements. Do not infer missing demographic facts or overwrite source data.

2. **Tenant and facility authorization**
   - Verify authenticated user, active tenant membership and role.
   - Verify active Patient belongs to the tenant and selected facility.
   - Require exactly one tested Sandbox connection and an active Organization with SATUSEHAT Organization ID.
   - Client credentials must belong to the authorized Organization ID.

3. **MPI lookup through AWS**
   - Supabase signs a short-lived assertion bound to user, tenant, role, local Organization, SATUSEHAT Organization, Patient, NIK digest and credential fingerprint.
   - AWS independently validates the API Gateway authorizer context and assertion, resolves its own facility credentials from Secrets Manager, obtains OAuth and queries the SATUSEHAT Patient MPI search.
   - NIK is sent only in the HTTPS request body; never log it or put it in URLs, assertions or audit metadata.
   - Return only match count and official IHS values required for classification.

4. **Deterministic classification**
   - Zero results: `not_found`; do not immediately create another Patient without rechecking the applicable SATUSEHAT workflow and user approval.
   - Exactly one result with exactly one official IHS identifier: `match_found`; require human review/confirmation in SATUCORE.
   - Multiple results, missing/ambiguous IHS, malformed Bundle or inconsistent count: `manual_review`; block confirmation.
   - The official SATUSEHAT flow says if an IHS is found, use it for RME data submission; if not found, proceed to the Patient-create-by-NIK workflow.

5. **Human IHS confirmation**
   - User explicitly confirms the displayed match.
   - Re-run MPI lookup through AWS at confirmation time.
   - Confirm only if the fresh result remains exactly one match and the IHS value equals the user's selected value.
   - Invoke the service-role-only atomic RPC.
   - Persist the verified IHS using `https://fhir.kemkes.go.id/id/ihs-number`, reject an IHS already linked to another local Patient, and audit the actor, tenant, Patient, facility, connection and confirmation method.
   - No autonomous identity linking.

6. **Patient create-by-NIK decision**
   - If MPI lookup returns no Patient, the official NIK workflow requires a Patient-create request with NIK identifier, full name, date of birth, gender, address and administrative-region information; the page marks these data points mandatory as indicated.
   - The official minimum-data table marks identifier, name, birthDate, gender, address and address-extension as mandatory; additional items and defaults are described separately.
   - SATUSEHAT/Dukcapil validates the submitted identity data. On successful validation SATUSEHAT generates a new IHS number; mismatches return errors that must be corrected against source evidence.
   - This is a distinct create-by-NIK path, not an MPI match confirmation. It must be explicitly approved by a human and protected against duplicate Patient creation.

7. **FHIR Patient payload readiness**
   - Validate FHIR R4 4.0.1 and the applicable SATUSEHAT Patient profile.
   - For an existing MPI patient, use the confirmed IHS number in the Patient reference elements of downstream clinical resources as the relevant use case requires.
   - For Patient create-by-NIK, construct the Patient payload with NIK and the official minimum demographic/address elements; do not require an IHS before the create operation because SATUSEHAT returns it after successful creation.
   - Verify Patient tenant/facility ownership and managingOrganization where applicable.
   - Recompute and compare the stored payload hash; require exact-resource approval by an active authorized approver.
   - Do not silently add or alter clinical/demographic facts to make a payload pass.

8. **Patient submission through AWS**
   - Supabase claims the idempotency key atomically before any outbound request.
   - AWS alone obtains OAuth and sends the approved FHIR Patient payload to the Sandbox endpoint.
   - AWS returns a minimized response; no token, raw Patient bundle or unnecessary PHI is logged or returned.
   - Supabase persists the actual HTTP response summary, remote Patient resource ID/IHS, transaction state and audit record.
   - If the remote outcome is unknown, mark reconciliation required and prohibit blind retry.

9. **Post-submission reconciliation**
   - Reconcile remote Patient ID/IHS, local Patient identifier, FHIR resource status, transaction ledger, approval and audit.
   - A successful HTTP response alone is insufficient: local persistence and audit must also succeed.
   - Distinguish `succeeded`, `failed`, `retry_pending` and `reconciliation_required`; never report simulated submissions as real.

## Release acceptance matrix

| Gate | PASS evidence required |
|---|---|
| MPI AWS egress | No direct SATUSEHAT fetch in Edge Function; AWS route and Lambda live |
| Tenant isolation | Positive and cross-tenant negative tests for authorizer, Patient and facility |
| MPI result | Synthetic Sandbox lookup with actual upstream status and sanitized result |
| Ambiguity | Zero, multiple, malformed and missing-IHS cases safely classified |
| IHS confirmation | Human confirmation plus fresh lookup and atomic RPC persistence |
| Identifier semantics | Stored verified IHS uses `https://fhir.kemkes.go.id/id/ihs-number` |
| No-match creation | Create-by-NIK is distinct, explicitly approved and idempotent |
| Submission approval | Exact payload hash and active approver enforced server-side |
| Submission AWS egress | No direct OAuth/FHIR call in Supabase Patient submit function |
| Idempotency | Concurrent duplicate claims cannot produce duplicate outbound Patient requests |
| Response handling | Actual Sandbox response persisted; uncertain outcomes block automatic retry |
| Audit/privacy | Tenant-scoped audit; no NIK, token, assertion or raw Patient response in logs/audit |
| End-to-end | Synthetic Patient journey passes from source through MPI, human confirmation or create-by-NIK, approval, AWS submission and reconciliation |

## Current reconciliation status (2026-12-08)

- **PASS:** Facility OAuth2 preflight for both configured Sandbox tenants (previously verified; not repeated here).
- **IMPLEMENTED, NOT DEPLOYED:** AWS MPI bridge and dedicated authorizer source on `fix/mpi-aws-egress`.
- **PATCHED IN BRANCH, NOT EXECUTED:** MPI bridge unit-test syntax and additional assertion coverage.
- **IMPLEMENTED IN BRANCH, NOT APPLIED:** RPC migration preserves the official `ihs-number` identifier system; no alternate URI conversion.
- **BLOCKED:** AWS MPI Lambda/API Gateway deployment path is not yet available through the connected deployment capabilities; no Lambda or route exists.
- **BLOCKED:** Live MPI Edge Function remains version 3 with direct OAuth/FHIR calls.
- **BLOCKED:** Live Patient submission Edge Function remains version 13 with direct OAuth/FHIR calls.
- **NOT VERIFIED:** Synthetic Sandbox MPI lookup, human confirmation, Patient create-by-NIK, Patient submission, idempotency/concurrency, cross-tenant runtime tests and actual remote reconciliation.

No changes to `main`, no live Supabase deployment and no production submission were made as part of this branch work.


## Document-source reconciliation (2026-12-08)

The implementation sequence above is grounded in the supplied SATUSEHAT MPI guide (v2.1, 23 October 2023) and checked against the currently published SATUSEHAT Platform pages:

- [MPI — Pasien dengan NIK](https://satusehat.kemkes.go.id/platform/docs/id/master-data/master-patient-index/pasien-nik/): GET Patient by NIK first; if an IHS is found, use it for RME submission; if not found, proceed to POST Create Patient.
- [MPI — ReST API](https://satusehat.kemkes.go.id/platform/docs/id/master-data/master-patient-index/rest-api-mpi/): OAuth2 client_credentials and FHIR R4 Patient search/create operations.
- [FHIR Patient resource](https://satusehat.kemkes.go.id/platform/docs/id/fhir/resources/patient/): the Patient IHS is obtained from MPI and the lookup is a FHIR GET.
- [SSRME technical prerequisites](https://satusehat.kemkes.go.id/platform/docs/id/fhir/prerequisites/): Patient IHS is required for downstream Patient-linked reporting.

The supplied MPI v2.1 guide explicitly marks the following NIK Patient data as mandatory for Create Patient: identifier, name, birthDate, gender, address and address-extension. Its workflow requires the initial GET search before POST create. The live official page also describes the same two-step decision. This is not permission to create on every lookup error: only a confirmed no-match may advance to the separately validated and human-approved create path. Errors, incomplete Bundles, pagination, ambiguous results or unavailable MPI must stop for retry/reconciliation/manual review.

The supplied SSRME technical guide v2.0 (1 September 2026) has separate prerequisites: RME integration and credentials, real-time encounter submission, available patient KYC service, and valid practitioner SIP at the relevant facility. SSRME access follows consent-based normal flow; emergency bypass is a distinct emergency path. These SSRME conditions are not substitutes for the MPI/Patient registration sequence and are not automatically part of the Patient-create transaction.

## Live Patient-submit baseline captured

- **VERIFIED:** Live Supabase Edge Function `satusehat-patient-submit` was version 13 at retrieval on 2026-12-08.
- **IMPLEMENTED:** Exact v13 `index.ts` source preserved at `supabase/functions/satusehat-patient-submit/live-baseline-v13/index.ts`; provenance recorded in the adjacent README.
- **VERIFIED:** The live v13 function performs OAuth token retrieval and FHIR Patient POST directly from Supabase Edge Functions. This violates the mandatory AWS-only egress architecture.
- **VERIFIED:** The v13 function already contains safeguards that must be retained in the replacement: authenticated user and active tenant role, tenant-scoped Patient FHIR resource, payload hash check, exact-resource approval and active approver, tested Sandbox connection, Organization ID and backend facility allowlist, idempotency ledger, transaction/audit persistence and unknown-outcome reconciliation.
- **VERIFIED:** v13 is a single Create Patient path. It does not enforce an MPI-first decision gate or the human-confirmed existing-IHS path. This must be corrected before any live Patient submission is enabled.
- **NOT DEPLOYED:** No change was made to the live Edge Function.

## Current branch/CI checkpoint

- Branch `fix/mpi-aws-egress` is 24 commits ahead of `main`, 0 behind, before the baseline snapshot commits recorded after this checkpoint. Recalculate branch comparison before any PR.
- GitHub Actions run [47959180616](https://github.com/SakTunggalMandiriJaya/ibm-bob-satucore/actions/runs/47959180616) completed successfully: Python MPI bridge job and Deno MPI policy job both completed with success (18 Python tests and 5 Deno tests).
- These tests validate the branch MPI implementation only. They do not prove AWS deployment, live Edge Function behavior, actual SATUSEHAT Sandbox connectivity, or Patient end-to-end completion.

No main-branch changes, live database migrations, Edge Function deployments, AWS resource deployments, secret changes or SATUSEHAT submissions were performed.


## Live schema reconciliation (read-only, 2026-12-08)

The live Supabase schema contains the following existing workflow structures; no database changes were made:

- `patient_identity_matches`: tenant, Patient, matching service, request reference, match status, matched IHS, candidate results, reviewer and review timestamp. Allowed states include `pending`, `matched`, `multiple_matches`, `no_match`, `error`, `human_review`.
- `submission_approvals`: tenant, exact FHIR resource, decision, approver, approved payload hash and decision timestamp.
- `integration_transactions`: tenant/facility/connection/resource references, idempotency key, request/response metadata and transaction status. A database UNIQUE constraint exists on `(tenant_id, idempotency_key)`; supported statuses include `processing`, `succeeded`, `failed`, `retry_pending`, and `reconciliation_required`.
- `patient_identifiers`: tenant/Patient-scoped identifiers with verification status.
- `confirm_satusehat_patient_ihs`: live SECURITY DEFINER RPC, with the expected tenant, Patient, Organization, connection, IHS and actor parameters.

RLS is enabled through tenant/role policies on the identity-match, identifier, approval and transaction tables. The Patient submission replacement must use server-side checks and must not rely on client-written match rows or approvals as proof without verifying their ownership, status and exact payload hash.

### Implementation guardrails from this inspection

1. Do not invent a new MPI-decision table before assessing whether `patient_identity_matches` can safely represent the authoritative SATUSEHAT lookup result. Verify the existing matching service values, candidate-result shape and write paths first.
2. A `no_match` state must be written only from a successful, complete AWS-mediated SATUSEHAT MPI response with zero matches. Network errors, malformed responses, pagination or multiple matches must never be converted to `no_match`.
3. The Create Patient path must require a current tenant/Patient-scoped `no_match` record, a validated FHIR Patient payload and a separate active human approval for the exact payload hash.
4. A confirmed `matched` IHS path must link the IHS atomically and must not call Patient POST.
5. Keep the existing unique idempotency constraint. The AWS bridge must not accept an untrusted client-supplied credential or Organization mapping; it must validate the signed assertion and resolve credentials from the facility-scoped Secrets Manager mapping.
6. The existing live connection table has both local `organization_id` and facility credential references. Resolve the Patient's owning facility and require exactly one matching tested connection; do not broaden to an arbitrary tenant-wide connection.

This schema evidence narrows the implementation design, but it does not yet prove the live MPI decision rows are populated correctly or that their write path is secure. Those must be traced before the create gate is implemented.


## Patient AWS bridge implementation checkpoint (2026-12-08)

### IMPLEMENTED IN BRANCH — not deployed

- `aws/lambda/satusehat-patient-create-bridge/patient_create.py`: AWS-only OAuth2 + MPI final recheck + FHIR Patient POST. It independently validates the signed assertion, facility context, payload hash, NIK identifier and required Patient fields; credentials are resolved from Secrets Manager. It blocks Patient POST if MPI returns any match, ambiguous/incomplete results, pagination, malformed data or transport failure.
- `supabase/functions/satusehat-patient-submit/index.ts`: replaces direct SATUSEHAT OAuth/FHIR calls with the AWS API Gateway bridge; preserves Supabase authentication, active tenant role, exact resource approval, payload hash, facility scope, idempotency claim, transaction/audit and reconciliation. It requires a fresh tenant/Patient-scoped MPI `no_match` record (maximum age 15 minutes), no existing local IHS identifier and one tested connection for the Patient's owning facility.
- `supabase/functions/satusehat-mpi-lookup/index.ts`: persists successful lookup decisions in `patient_identity_matches` with `matching_service=satusehat_mpi`; audit is persisted before the decision row, so an audit failure cannot create a usable no-match gate. Match/ambiguous states cannot authorize Create Patient.
- `supabase/functions/satusehat-patient-submit/policy.ts`: deterministic freshness/status gate; unit tests cover fresh, stale, future, matched, ambiguous, wrong-service, invalid timestamp and missing-decision cases.
- `aws/lambda/satusehat-mpi-authorizer/authorizer.py`: supports the `submitter` role needed by the dedicated Patient-create route.
- `docs/integrations/satusehat-aws-patient-create-bridge.md`: request/response contract, required AWS config, least-privilege policy and deployment sequence.

### CI evidence

- **VERIFIED:** GitHub Actions run [47961792454](https://github.com/SakTunggalMandiriJaya/ibm-bob-satucore/actions/runs/47961792454) completed successfully. MPI bridge Python tests, Patient-create bridge Python tests, Patient submit Edge Function type-check, MPI lookup Edge Function type-check and MPI policy tests all passed.
- **VERIFIED:** GitHub Actions run [47961907849](https://github.com/SakTunggalMandiriJaya/ibm-bob-satucore/actions/runs/47961907849) completed successfully for the new deterministic Patient-create MPI gate policy test file.
- A later run is validating the integrated MPI policy import and updated workflow; confirm its final result before treating the branch as fully green.
- These are automated branch tests, not actual AWS/SATUSEHAT Sandbox integration evidence.

### Live infrastructure and remaining deployment gates

- **VERIFIED:** Existing Lambda `satucore-satusehat-sandbox-patient-bridge` and IAM role `SATUCORE-SATUSEHAT-PatientBridgeRole` exist. The existing Lambda has no API Gateway integration/route in the inspected API. It was not overwritten; its deployed package source has not yet been reconciled with the new branch implementation.
- **VERIFIED:** Existing Patient Bridge role currently reads only the TenantA/TenantB Sandbox Secrets Manager secrets and writes to the SATUCORE sandbox Lambda log-group namespace. It does not yet have access to a dedicated Patient-create assertion secret.
- **VERIFIED:** API Gateway API `vpwt4mhknc` has no `POST /patient-create` route; stage `$default` has `AutoDeploy=false`.
- **BLOCKED / NOT DEPLOYED:** Dedicated Patient-create HMAC secret, Lambda function/package, execution-role permission, dedicated Lambda authorizer, API integration/route, Lambda invoke permissions and explicit API deployment remain to be configured under an approved deployment window.
- **NOT DEPLOYED:** Supabase Edge Function `satusehat-patient-submit` remains live version 13. No Edge Function, database migration, IAM policy, Lambda, API route, API stage, secret or live database record was changed.
- **NOT VERIFIED:** Real synthetic Sandbox MPI recheck, Patient POST, remote Patient ID/IHS persistence, concurrency behavior against live Supabase, cross-tenant negative runtime tests and end-to-end reconciliation.

The branch implementation is not a claim of live integration. Do not enable the new Edge Function until the AWS route, authorizer, secret and Lambda are deployed and verified.


### Final branch CI checkpoint (2026-12-08)

- **PASS:** GitHub Actions run [47962090241](https://github.com/SakTunggalMandiriJaya/ibm-bob-satucore/actions/runs/47962090241) completed successfully on branch `fix/mpi-aws-egress`.
- Patient-create bridge: 23 Python unit tests passed, including signed-assertion checks, tenant binding, payload integrity, Patient minimum data, final MPI match block, MPI transport failure, Patient POST timeout and unreadable success-response reconciliation.
- Existing MPI bridge: 18 Python unit tests passed.
- Deno type checks passed for both Patient-submit and MPI-lookup Edge Functions.
- Deno MPI policy tests and Patient-create fresh no-match gate tests passed.
- This is branch CI evidence only; it is not evidence of deployed AWS resources or live SATUSEHAT Sandbox transactions.
