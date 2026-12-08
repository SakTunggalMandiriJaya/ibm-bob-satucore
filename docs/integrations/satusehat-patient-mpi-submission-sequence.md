# SATUSEHAT Patient, MPI and IHS Confirmation — End-to-End Sequence

## Mandatory network topology

All SATUSEHAT traffic is mediated by AWS:

`SATUCORE Frontend → Supabase → AWS API Gateway/Lambda → SATUSEHAT Sandbox`

Responses return through AWS to Supabase and then the frontend. Neither the browser nor Supabase Edge Functions call SATUSEHAT OAuth/FHIR endpoints directly.

## Authoritative identity distinction

Two identifier systems must remain distinct:

- MPI lookup response: `https://fhir.kemkes.go.id/id/ihs-number`
- Identifier carried by a Patient resource: `https://fhir.kemkes.go.id/id/patient-ihs-number`

The MPI response value may be the same IHS number, but the identifier-system URI is not interchangeable. After an authorized user explicitly confirms a unique, freshly re-queried MPI match, persist the value locally under the Patient-resource identifier system with `verification_status='verified'`. Preserve the original source and audit lineage.

## Required sequence

1. **Patient source and normalization**
   - Preserve original uploaded source values and lineage.
   - Resolve one valid 16-digit NIK identifier for the selected local Patient.
   - Do not infer missing demographic facts or overwrite source data.

2. **Tenant and facility authorization**
   - Verify authenticated user, active tenant membership and role.
   - Verify active Patient belongs to the tenant and selected facility.
   - Require exactly one tested Sandbox connection and an active Organization with SATUSEHAT Organization ID.

3. **MPI lookup through AWS**
   - Supabase signs a short-lived assertion bound to user, tenant, role, local Organization, SATUSEHAT Organization, Patient, NIK digest and credential fingerprint.
   - AWS independently validates the API Gateway authorizer context and assertion, resolves its own facility credentials from Secrets Manager, obtains OAuth and queries the SATUSEHAT Patient MPI search.
   - NIK is sent only in the HTTPS request body; never log it or put it in URLs, assertions or audit metadata.
   - Return only match count and official IHS values required for classification.

4. **Deterministic classification**
   - Zero results: `not_found`; no automatic Patient creation or IHS link.
   - Exactly one result and exactly one official IHS value: `match_found`; require human review.
   - Multiple results, missing/ambiguous IHS, malformed Bundle or inconsistent count: `manual_review`; block confirmation.

5. **Human IHS confirmation**
   - User explicitly confirms the displayed match.
   - Re-run MPI lookup through AWS at confirmation time.
   - Confirm only if the fresh result remains exactly one match and the IHS value equals the user's selected value.
   - Invoke the service-role-only atomic RPC.
   - Persist the IHS under `https://fhir.kemkes.go.id/id/patient-ihs-number`, reject an IHS already linked to another local Patient, and audit the actor, tenant, Patient, facility, connection and confirmation method.
   - No autonomous identity linking.

6. **FHIR Patient payload readiness**
   - Before any Patient submission, validate FHIR R4 4.0.1 and the applicable SATUSEHAT Patient profile.
   - Require the confirmed, verified canonical IHS identifier where the selected workflow requires an existing SATUSEHAT Patient reference.
   - Verify Patient tenant/facility ownership and managingOrganization.
   - Recompute and compare the stored payload hash; require exact-resource approval by an active authorized approver.
   - Do not silently add or alter clinical/demographic facts to make a payload pass.

7. **Patient submission through AWS**
   - Supabase claims the idempotency key atomically before any outbound request.
   - AWS alone obtains OAuth and sends the approved FHIR payload to the Sandbox endpoint.
   - AWS returns a minimized response; no token, raw Patient bundle or unnecessary PHI is logged or returned.
   - Supabase persists the actual HTTP response summary, remote resource ID, transaction state and audit record.
   - If the remote outcome is unknown, mark reconciliation required and prohibit blind retry.

8. **Post-submission reconciliation**
   - Reconcile remote Patient ID/IHS, local Patient identifier, FHIR resource status, transaction ledger, approval and audit.
   - A successful HTTP response alone is insufficient: local persistence and audit must also succeed.
   - Distinguish `succeeded`, `failed`, `retry_pending` and `reconciliation_required`; never report simulated submissions as real.

## Release acceptance matrix

| Gate | PASS evidence required |
|---|---|
| MPI AWS egress | No direct SATUSEHAT fetch in Edge Function; AWS route and Lambda live |
| Tenant isolation | Positive and cross-tenant negative tests for authorizer, Patient and facility |
| MPI result | Synthetic Sandbox lookup with actual upstream status and sanitized result |
| Ambiguity | Zero, multiple, malformed and missing-IHS cases safely blocked/classified |
| IHS confirmation | Human confirmation plus fresh lookup and atomic RPC persistence |
| Identifier semantics | Stored canonical Patient identifier URI is `patient-ihs-number`; MPI source URI retained distinctly |
| Submission approval | Exact payload hash and active approver enforced server-side |
| Submission AWS egress | No direct OAuth/FHIR call in Supabase Patient submit function |
| Idempotency | Concurrent duplicate claims cannot produce duplicate outbound Patient requests |
| Response handling | Actual Sandbox response persisted; uncertain outcomes block automatic retry |
| Audit/privacy | Tenant-scoped audit; no NIK, token, assertion or raw Patient response in logs/audit |
| End-to-end | Synthetic Patient journey passes from source through MPI, human confirmation, approval, AWS submission and reconciliation |

## Current reconciliation status (2026-12-08)

- **PASS:** Facility OAuth2 preflight for both configured Sandbox tenants (previously verified; not repeated here).
- **IMPLEMENTED, NOT DEPLOYED:** AWS MPI bridge and dedicated authorizer source on `fix/mpi-aws-egress`.
- **PATCHED IN BRANCH, NOT EXECUTED:** MPI bridge unit-test syntax and additional assertion coverage.
- **IMPLEMENTED IN BRANCH, NOT APPLIED:** Migration to normalize confirmed IHS values to the Patient-resource identifier URI.
- **BLOCKED:** AWS MPI Lambda/API Gateway deployment path is not yet available through the connected deployment capabilities; no Lambda or route exists.
- **BLOCKED:** Live MPI Edge Function remains version 3 with direct OAuth/FHIR calls.
- **BLOCKED:** Live Patient submission Edge Function remains version 13 with direct OAuth/FHIR calls.
- **NOT VERIFIED:** Synthetic end-to-end MPI lookup, human confirmation, Patient submission, idempotency/concurrency, cross-tenant runtime tests and actual remote reconciliation.

No changes to `main`, no live Supabase deployment and no production submission were made as part of this branch work.
