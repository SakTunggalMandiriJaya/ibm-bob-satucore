# SATUCORE — Acceptance Test Plan

| Field | Baseline |
|---|---|
| Document ID | SATUCORE-04-ATP |
| Version / status | 0.1 / Proposed test plan; no test execution claimed |
| Date | 27 November 2026 (Asia/Jakarta) |
| Scope | Synthetic Patient-first `SCAN → MAP → VALIDATE → HUMAN APPROVAL → SEND → MONITOR` MVP defined by 01 PRD and released by 02 RDP |

## 1. Test rules and evidence

Run only against synthetic fixtures. Each result records build/commit, configuration profile (without secrets), tenant, actor role, fixture version, rule-set version, timestamp, result, screenshot/log reference and reviewer. A test passes only when expected outcome and evidence exist. A test labelled simulated cannot satisfy a real Sandbox acceptance criterion.

## 2. Acceptance gates

| Gate | Tests required | Acceptance |
|---|---|---|
| Day 1 / G1 | SEC, ING, SCAN | Server-side tenant isolation, immutable ingestion and SCAN proof pass. |
| Day 2 / G2 | MAP, LIN, PAT, VAL | Human-reviewed lineage and deterministic Patient/FHIR validation proof pass. |
| Day 3 / G3 | APR, INT, MON | Approval guard, audit/monitoring and real Sandbox result **or blocker proof** pass. |
| Demo / G4 | One happy path + negative + cross-tenant + send branch | Presenter can distinguish implemented/simulated/blocked/planned. |

## 3. Test cases

| ID | Scenario / steps | Expected result | Gate |
|---|---|---|---|
| SEC-01 | Sign in as Tenant A and request a Tenant B batch/file/mapping/transaction by guessed ID. | 403/404 without existence disclosure; audit safe denial; no data exposed. | D1 |
| SEC-02 | Alter tenant ID in browser request; repeat for upload, approval and audit endpoint. | Server derives tenant from identity; all cross-tenant writes/reads denied. | D1/D3 |
| SEC-03 | Inspect browser payload, logs and repository configuration during configured integration. | No client secret/access token/NIK appears; secrets remain server-side. | D1 |
| ING-01 | Upload valid synthetic CSV with minimum Patient candidate fields. | Tenant-scoped batch, immutable original/hash, preview and audit event created. | D1 |
| ING-02 | Upload valid synthetic XLSX. | Same as ING-01 with schema/profile recorded. | D1 |
| ING-03 | Upload unsupported/corrupt/oversized file. | Safe reject with actionable error; no partial batch treated as ready. | D1 |
| ING-04 | Try changing/replacing preserved source after mapping starts. | Source stays immutable; new upload/version required. | D1 |
| SCAN-01 | Profile fixture with missing mandatory candidates and malformed date. | Findings identify field/row/evidence and do not mutate source. | D1 |
| SCAN-02 | Profile duplicate identity candidate fixture. | Duplicate/ambiguous finding; no automatic merge. | D1 |
| SCAN-03 | Profile unrecognized local terminology and document field. | Terminology/document findings shown as unresolved, not invented mappings. | D1 |
| SCAN-04 | Verify profile totals against fixture rows/columns. | Metrics are reproducible and not placeholder numbers. | D1 |
| MAP-01 | Request suggestions for a recognizable synthetic schema. | Each suggestion has path, rationale/evidence, confidence and provider/mode label. | D2 |
| MAP-02 | Reviewer accepts, edits and rejects different suggestions. | Decisions, actor/time and mapping version preserved; source unchanged. | D2 |
| MAP-03 | Use unavailable AI provider/mock mode. | Deterministic/mock label visible; no claim of AI inference. | D2 |
| LIN-01 | Trace canonical Patient field back to source value and mapping decision. | Complete lineage is navigable and immutable. | D2 |
| LIN-02 | Edit an accepted mapping after approval. | Prior approval invalidated; revalidation and reapproval required. | D2 |
| PAT-01 | Normalize valid synthetic patient after approved mapping. | Canonical Patient created with source/mapping links. | D2 |
| PAT-02 | Process missing/ambiguous identifier. | No automatic merge/send; reviewer action required. | D2 |
| VAL-01 | Validate a complete canonical Patient and FHIR preview. | Generic and SATUSEHAT-aware results recorded separately with rule source/version. | D2 |
| VAL-02 | Omit required value / use invalid date. | Deterministic failure names path/rule/remediation; cannot approve/send. | D2 |
| VAL-03 | Supply unsupported terminology code/system/path. | Failure or explicit unresolved status; no code invented. | D2 |
| VAL-04 | Check generic FHIR pass with SATUSEHAT-specific failure fixture. | UI does not call it SATUSEHAT conformant. | D2 |
| APR-01 | Attempt SEND before validation pass. | Denied; audit event records reason. | D3 |
| APR-02 | Attempt SEND after validation but before named approval. | Denied; no outbound request. | D3 |
| APR-03 | Approve exact valid artefact, then alter mapping/record. | Approval invalidated; reapproval required. | D3 |
| INT-01 | Configure no Sandbox credentials/Organization ID/scope. | Blocked state identifies missing prerequisite; no fabricated response. | D3 |
| INT-02 | Configure valid authorized Sandbox prerequisites and submit approved artefact. | Backend-only request; capture correlation and actual redacted response/status. | D3 |
| INT-03 | Simulate timeout/5xx/network failure. | Transaction is failed/unknown with remediation; never success. | D3 |
| INT-04 | Attempt cross-tenant Organization/credential use. | Server denies before outbound request. | D3 |
| INT-05 | Run MPI lookup with no/ambiguous match. | Record result; route to human review; no automatic merge or KYC claim. | D3 |
| INT-06 | Request unknown Master Wilayah/MSI value. | Explicit unresolved/error; no invented territorial/facility code. | D3 |
| MON-01 | Review submission timeline after success, failure and blocked tests. | State, actor, time, validation/mapping version and remediation are auditable. | D3 |
| MON-02 | Run labelled simulation. | It remains visually/audit-distinct from actual external response. | D3 |
| MON-03 | Inspect audit access as another tenant. | Access denied under SEC rules. | D3 |

## 4. Demo acceptance script

1. Sign in as Tenant A and upload a synthetic Patient CSV/XLSX.
2. Show source preservation and SCAN profile/findings.
3. Show mapping suggestion, human change/approval and lineage.
4. Show canonical and FHIR R4 Patient previews plus rule-versioned validation.
5. Show an invalid/duplicate/ambiguous negative case cannot proceed.
6. Show Tenant B cannot access Tenant A evidence.
7. Show human approval then either an actual authorized Sandbox result or the exact prerequisite blocker and separately labelled simulation.
8. Show monitoring/audit records and articulate out-of-scope KYC, SSRME, claims and production functionality.

## 5. Exit reporting template

For each gate report: test ID; pass/fail/blocked/not run; evidence location; actual versus simulated status; defect/owner; retest status. A blocked Sandbox test is an acceptable Day 3 outcome only if prerequisites, no-request proof, and the simulation label are evidenced. It is not an acceptable claim of integration success.
