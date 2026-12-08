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
