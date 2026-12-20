# SATUSEHAT Existing Patient MRN Linkage — Implementation Contract

**Status:** Backend source implemented on feature branch / not deployed  
**Date:** 2026-12-20  
**Repository:** `SakTunggalMandiriJaya/ibm-bob-satucore`  
**Base commit:** `ff66ece23519699d23b9b4d2dee0263f9307d2c1`  
**Branch:** `feature/satusehat-existing-patient-mrn-linkage-20261220`

## 1. Objective

Add a backend-only, human-approved workflow to associate an existing Tenant facility MRN with an already-existing SATUSEHAT Patient. This operation must never create a second national Patient identity.

The approved Patient UI baseline dated 2026-12-02 remains frozen. No UI redesign or behavior change is in scope.

## 2. Authoritative source findings

### 2.1 SATUSEHAT Patient API

The current official Patient REST API catalogue documents:

- GET `/fhir-r4/v1/Patient?identifier={system}|{value}` for search.
- GET `/fhir-r4/v1/Patient/{id}` for an existing Patient.
- POST `/fhir-r4/v1/Patient` for creation (not used by this workflow).
- PATCH `/fhir-r4/v1/Patient/{id}` for partial update.
- The documented PATCH body is a JSON array with `op`, `path`, and `value`.
- The catalogue says only `replace` is currently available.

Official references:
- https://satusehat.kemkes.go.id/platform/docs/id/api-catalogue/onboardings/apis/patient/
- https://satusehat.kemkes.go.id/platform/docs/id/interoperability/data-kelahiran/
- https://satusehat.kemkes.go.id/platform/docs/id/fhir/resources/patient/

### 2.2 Facility MRN identifier

The SATUSEHAT Data Kelahiran documentation identifies the facility MRN as:

- `Patient.identifier.use = official`
- `Patient.identifier.system = http://sys-ids.kemkes.go.id/mrn/{{organization-ihs-number}}`
- `Patient.identifier.value = facility-local MRN`

For Tenant B, the Organization component must come from the verified SATUSEHAT Organization ID stored against the selected local Organization. Do not use the local Supabase organization UUID.

### 2.3 IHS URI discrepancy — do not migrate blindly

Official SATUSEHAT pages currently expose inconsistent examples:
- The Patient API GET response example uses `https://fhir.kemkes.go.id/id/ihs-number`.
- The Patient resource reference documents `https://fhir.kemkes.go.id/id/patient-ihs-number`.
- The Data Kelahiran terminology table uses `https://fhir.kemkes.go.id/id/ihs-number`.

The live SATUCORE confirmation RPC and existing linked rows use `patient-ihs-number`, while the live MPI lookup Edge Function declares `ihs-number`.

**Decision:** do not rewrite existing identifiers or change the confirmation RPC URI until the exact accepted URI is verified against the authenticated Sandbox Patient response and/or written SATUSEHAT guidance. The MRN workflow must use the confirmed IHS value as the Patient logical ID and verify the fetched Patient's identifiers; it must not infer the identifier URI from a local constant.

## 3. Preconditions

The backend must independently verify all of the following:

1. Valid Supabase user JWT and active tenant membership.
2. Caller role is explicitly authorized for MRN linkage and outbound submission.
3. Patient, local Organization, connection, and all related records belong to the same tenant.
4. Organization is active and has a SATUSEHAT Organization ID.
5. Exactly one tested Sandbox connection exists for that Organization.
6. The Sandbox facility authorization allowlist includes that exact SATUSEHAT Organization ID.
7. Exactly one verified IHS linkage exists for the local Patient; conflicting IHS identifiers or duplicate values block the operation.
8. Exactly one non-empty facility MRN exists for the local Patient.
9. No other local Patient in the same Organization owns that MRN.
10. A fresh MPI lookup/confirmation exists and the local demographics agree with the fetched SATUSEHAT Patient to the extent required by the approved identity policy.
11. Patient GET and PATCH support, version behavior, content type, and response semantics have been checked against the authenticated Sandbox CapabilityStatement / current official catalogue.
12. The exact identifier-array change has a human approval bound to a deterministic payload hash.

Any missing precondition returns a blocked/manual-review result. OAuth, network, 4xx/5xx, ambiguous MPI, or incomplete data must never be treated as an MPI no-match.

## 4. Operation contract

### 4.1 Prepare / preview (read-only)

Input:
- `tenant_id`
- `patient_id`
- `connection_id`

The backend loads the scoped local Patient, facility MRN, Organization and confirmed IHS linkage, then GETs the existing SATUSEHAT Patient by its logical ID.

The response is accepted only if:
- HTTP response is successful;
- `resourceType === "Patient"`;
- returned `id` exactly equals the confirmed IHS Number;
- demographics pass the approved identity comparison;
- the returned resource has an identifier array;
- the facility MRN system URI is constructed from the verified SATUSEHAT Organization ID.

Construct the proposed identifier array by preserving every identifier returned by SATUSEHAT and adding exactly one official facility MRN identifier. If the same MRN system/value already exists, classify as already-linked and do not PATCH. If the same MRN system exists with a different value, or the target value is already assigned to another identity, block for human review.

Preview output must include:
- target IHS / Patient logical ID;
- facility Organization ID;
- local MRN;
- existing identifiers (sensitive values masked in ordinary UI/logs);
- proposed identifier-array change;
- source Patient version metadata (if provided);
- deterministic SHA-256 approval hash;
- warnings and validation findings.

Never write NIK or other identifiable patient data to cloud AI.

### 4.2 Human approval

Approval must be server-side and bound to:
- tenant, local patient, Organization, Sandbox connection;
- target SATUSEHAT Patient ID;
- exact existing identifier-array snapshot;
- exact proposed identifier array;
- source version metadata / ETag where supported;
- deterministic payload hash;
- approving user, role and timestamp.

Any change in the fetched Patient, MRN, Organization, IHS linkage, or payload invalidates the approval and requires a fresh preview and approval.

The existing `submission_approvals` table is currently tied to `fhir_resource_id` and `approved_payload_hash`. Do not overload it without a reviewed schema/relationship design. A dedicated MRN-linkage approval record or a rigorously defined linkage operation resource may be required.

### 4.3 Send (write)

After rechecking approval and all preconditions, send one PATCH to:

```http
PATCH /fhir-r4/v1/Patient/{confirmed-IHS}
Authorization: Bearer {Sandbox access token}
Content-Type: application/json
Accept: application/fhir+json
```

The documented PATCH operation supports `replace`. The proposed request is a single replacement of the `/identifier` element with the full preserved-plus-new identifier array:

```json
[
  {
    "op": "replace",
    "path": "/identifier",
    "value": [
      "...complete existing identifiers preserved...",
      {
        "use": "official",
        "system": "http://sys-ids.kemkes.go.id/mrn/{SATUSEHAT_ORGANIZATION_ID}",
        "value": "{FACILITY_MRN}"
      }
    ]
  }
]
```

The ellipsis above is explanatory only and is not a valid request value. The implementation must build the actual array from the live GET response; it must never send a truncated or illustrative payload.

Do not assume PATCH append support. Do not POST a Patient. Do not use a local draft as a substitute for the live SATUSEHAT Patient.

Before sending, verify whether the Sandbox supports version-aware PATCH / conditional updates. If supported, use the documented concurrency control from the live CapabilityStatement. If not supported, minimize the GET-to-PATCH interval and require a fresh GET immediately before transmission.

### 4.4 Monitor / verify

After PATCH:
1. Persist the actual HTTP status and sanitized actual response.
2. GET the same Patient again.
3. Verify the IHS identity and exact facility MRN system/value.
4. Verify no pre-existing identifier was lost.
5. Mark success only after the GET verification passes.
6. If PATCH outcome is ambiguous (timeout/connection loss), GET first. Never blindly replay PATCH.
7. If PATCH succeeded but local persistence failed, mark reconciliation required and recover from SATUSEHAT GET; do not send again.
8. Save actor, approver, tenant, Organization, connection, Patient, payload hash, idempotency key, request/response metadata and timestamps in the audit/transaction ledger.

## 5. Idempotency and concurrency

- Use a unique tenant-scoped idempotency key.
- Atomically claim the transaction before the outbound PATCH.
- Reject key reuse for a different Patient, Organization, MRN or payload hash.
- A completed prior transaction returns its stored outcome.
- A processing or reconciliation-required transaction is not resubmitted automatically.
- Recheck whether the exact MRN already exists before any PATCH.
- Preserve all identifiers not targeted by the MRN operation.
- Never overwrite another facility's MRN identifier.

## 6. Data and security boundaries

- All calls to SATUSEHAT occur server-side.
- Supabase service-role credentials and SATUSEHAT secrets remain server-side.
- Every query is scoped by tenant and Organization; service-role use requires explicit server-side ownership and role checks.
- Do not send NIK, names, DOB, address or other patient identifiers to cloud AI.
- Mask identifiers in ordinary logs and user-facing diagnostics.
- Store the actual API response only in the protected transaction/audit store with least-privilege access.
- Preserve the original source record, canonical Patient, local FHIR draft and SATUSEHAT resource as distinct records/states.
- No Sandbox or Production submission is performed as part of this specification.

## 7. Current live findings (read-only, 2026-12-20)

- Supabase project: `vffribtxjxzkydfwrqre`, status active/healthy.
- Live `satusehat-mpi-lookup`: ACTIVE v12.
- Live `satusehat-patient-submit`: ACTIVE v19; this function is not present in the current repository tree and its observed implementation is Patient POST only.
- Live database: 66 local Patient rows, 103 patient identifiers, 66 Patient FHIR drafts, zero integration transactions at inspection.
- Tenant B: 14 local Patient rows, 14 local source MRNs, 4 confirmed IHS links.
- The previously investigated Sandbox test patient has one local Tenant B Patient, one local MRN and one facility Organization. This is not proof that the remote Patient currently contains the Tenant B MRN.
- Existing Tenant B connection is marked tested and uses the SATUSEHAT Sandbox host. This does not alone prove that every outbound operation or facility scope is authorized.
- `integration_transactions` already has a tenant/idempotency-key unique constraint and supports `reconciliation_required`.
- `submission_approvals` is currently coupled to `fhir_resource_id`; do not assume it is directly suitable for a linkage operation.

## 8. Implementation status and remaining work

Implemented on this feature branch:
- New JWT-protected Edge Function `satusehat-patient-mrn-linkage` with `preview`, `approve`, `send`, and `verify` actions.
- Dedicated `patient_mrn_linkage_operations` migration; no reuse of the existing FHIR-resource-bound `submission_approvals` table.
- Deterministic policy helpers and synthetic Deno tests for IHS uniqueness, identifier preservation, already-linked/no-op behavior, conflict handling, stable hashing and identity matching.
- `supabase/config.toml` enables JWT verification for the new function.
- Send is fail-closed behind `SATUSEHAT_MRN_PATCH_ENABLED`, `SATUSEHAT_MRN_PATCH_CONCURRENCY_VERIFIED`, and the existing tenant-scoped `SATUSEHAT_VERIFIED_FACILITY_SCOPES` allowlist.
- The implementation rechecks local MRN and confirmed IHS at send time, checks the approver remains active, claims the operation atomically, never calls Patient POST, and requires GET verification after PATCH.

Still outstanding:
1. Execute Deno tests and the repository build; they have not yet been run in this session.
2. Apply the migration and deploy the Edge Function only after separate explicit approval.
3. Verify the authenticated Sandbox CapabilityStatement, actual PATCH response/content type, ETag/concurrency behavior and exact facility authorization before enabling send.
4. Run one controlled synthetic Sandbox workflow and verify the actual response, operation ledger and audit events.
5. Keep the IHS URI discrepancy unresolved; do not rewrite existing identifiers without authenticated evidence or written SATUSEHAT clarification.
6. Do not merge to `main` or modify the approved UI baseline without separate approval.

## 9. Acceptance criteria

- Existing SATUSEHAT Patient is reused; no Patient POST occurs.
- MRN system uses the exact verified SATUSEHAT Organization ID.
- Exact current Patient identifiers are preserved.
- Human approval covers the exact outbound change.
- Duplicate MRN / ambiguous identity / API failure all block safely.
- Only one PATCH is sent for one approved idempotency key.
- Actual PATCH response and subsequent GET are recorded.
- Cross-tenant and cross-Organization attempts are denied.
- Approved Patient UI baseline remains unchanged.
- No real patient data is used in tests; use synthetic data.
