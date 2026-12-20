# SATUSEHAT Existing Patient MRN Linkage — Implementation Status

**Updated:** 2026-12-20  
**Repository:** `SakTunggalMandiriJaya/ibm-bob-satucore`  
**Branch:** `feature/satusehat-existing-patient-mrn-linkage-20261220`  
**Base:** `ff66ece23519699d23b9b4d2dee0263f9307d2c1`

## Evidence status

- **VERIFIED — repository:** Dedicated Edge Function source, deterministic policy helpers, synthetic unit tests, migration, and JWT configuration are committed on this feature branch.
- **VERIFIED — live schema (read-only):** The function's referenced source columns exist on `patients`, `patient_identifiers`, `organizations`, `satusehat_connections`, `tenant_members`, and `audit_logs`. The proposed operation table does not yet exist in the live database.
- **DOCUMENTED — SATUSEHAT:** Patient PATCH uses HTTP `PATCH`, `Content-Type: application/json`, and a JSON array with `op`, `path`, and `value`; only `replace` is documented as available. The facility MRN system is `http://sys-ids.kemkes.go.id/mrn/{SATUSEHAT_ORGANIZATION_ID}`.
- **BLOCKED — runtime verification:** The migration has not been applied; the Edge Function has not been deployed; Deno tests have not yet been executed; no Sandbox Patient write has been attempted.
- **BLOCKED — operational enablement:** Actual Sandbox Patient PATCH behavior, concurrency behavior, and the facility's exact authorization scope must be verified before setting the send feature gates.

## Implemented source contract

New backend function: `satusehat-patient-mrn-linkage`

Actions:

1. `preview` — tenant-scoped read-only local checks and SATUSEHAT Patient GET; builds the full preserved identifier array and a deterministic SHA-256 hash.
2. `approve` — stores human approval against the exact operation hash and records approver identity/time.
3. `send` — rechecks local MRN, confirmed IHS, Organization, active approver, tenant facility allowlist, Sandbox connection, CapabilityStatement read/update interactions, remote Patient snapshot and approval hash; atomically claims the operation before one PATCH.
4. `verify` — GET-only reconciliation for sent or ambiguous operations; never resends.

The workflow never calls Patient POST. It preserves all existing remote identifiers and appends exactly one facility MRN identifier. If the MRN is already present with the exact system/value, it records `already_linked` without PATCH. Conflicts and ambiguous identity stop for review.

## Send safety gates

The send action is disabled unless all of the following are true:

- `SATUSEHAT_MRN_PATCH_ENABLED=true`
- `SATUSEHAT_MRN_PATCH_CONCURRENCY_VERIFIED=true`
- `SATUSEHAT_VERIFIED_FACILITY_SCOPES` contains the exact SATUSEHAT Organization ID under the correct tenant UUID.
- The connection uses the configured official SATUSEHAT Sandbox token/API URLs and is marked `tested`.
- A fresh GET matches the approved snapshot immediately before PATCH. The code requires the fresh GET to include `meta.versionId` or an ETag, records the version metadata in the approval hash, but does not send an undocumented `If-Match` header. The concurrency gate must remain off until the facility/operator verifies the supported update behavior and accepts the immediate-read strategy or a documented conditional mechanism.

The IHS URI discrepancy remains unresolved. The code accepts exactly one verified local IHS link from the two documented URI variants, then requires the fetched SATUSEHAT Patient to contain exactly one matching official IHS identifier. It does not rewrite local IHS identifiers.

## Database and security

Migration: `20261220130000_patient_mrn_linkage_operations.sql`

- Dedicated operation/approval ledger; it does not overload `submission_approvals`.
- RLS enabled; no direct `anon` or `authenticated` table privileges; service-role-only access.
- Tenant-scoped idempotency unique constraint.
- Stores the exact original/proposed identifier arrays, payload hash, approver, send claim, provider response, verification resource, and reconciliation state.
- The Edge Function independently validates the authenticated JWT and active tenant role before using the service-role client.

## Outstanding work before any live use

1. Review the branch diff and run `deno test supabase/functions/satusehat-patient-mrn-linkage/policy_test.ts` from the repository root.
2. Run the repository frontend build to confirm no regression; no frontend files were changed.
3. Review and apply the migration only after explicit approval and a verified rollback plan.
4. Deploy the new Edge Function only after explicit approval.
5. Verify authenticated Sandbox CapabilityStatement and Patient GET using an authorized synthetic/SATUSEHAT-provided test identity.
6. Verify ETag/concurrency semantics and facility authorization. Keep send gates disabled until confirmed.
7. Run preview → approval → one controlled Sandbox PATCH → GET verification with synthetic data, then inspect the actual API response, transaction state and audit events.
8. Do not merge to `main`, change the approved UI, or submit real patient data without separate authorization.

No migration, deployment, merge, or external Patient write was performed for this implementation.
