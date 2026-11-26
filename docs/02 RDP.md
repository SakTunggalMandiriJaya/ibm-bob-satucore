# SATUCORE — Release & Deployment Plan (RDP)

| Field | Baseline |
|---|---|
| Document ID | SATUCORE-02-RDP |
| Version / status | 0.1 / Hackathon baseline — proposed, not deployment evidence |
| Date | 27 November 2026 (Asia/Jakarta) |
| Governing requirements | 01 PRD; architecture: 03; proof: 04 |

## 1. Release intent

Release a Windows-localhost, synthetic-only demonstration of the Patient-first workflow: `SCAN → MAP → VALIDATE → HUMAN APPROVAL → SEND → MONITOR`, as defined by PRD-01 through PRD-10. This plan does not authorize production deployment, use of real patient data, or an external call without verified tenant credentials/scope. It is a release design, not evidence that a release has been built, deployed, or accepted.

## 2. Release gates

| Gate | Required evidence | Fail disposition |
|---|---|---|
| G0 Baseline | Actual repository/backup located; baseline reconciled; source references versioned; no secrets in Git. | Stop and document missing baseline. |
| G1 Day 1 | Tenant/role enforcement, synthetic ingest, immutable source record, profile and SCAN evidence; ATP D1 passes. | No Day 2 feature dependency may be called complete. |
| G2 Day 2 | Reviewed mapping, lineage, canonical/FHIR Patient preview, deterministic validation; ATP D2 passes. | No approval/send available for invalid/unreviewed data. |
| G3 Day 3 | Approval gate, audit/monitoring, Sandbox readiness assessment and actual response **or documented blocker**; ATP D3 passes. | Demo uses labelled blocked/simulated branch only. |
| G4 Demo | Clean synthetic dataset; scripted evidence; known limitations; cross-tenant and failure proof. | No claim of completed workflow. |

## 3. Three-day milestone plan

| Day | Scope | Exit evidence |
|---|---|---|
| 1 — Foundation & SCAN | Inspect existing code; choose smallest compatible stack; migration/tenant/auth design; CSV/XLSX ingest, preview, profile and SCAN. | G0/G1 artefacts, screenshot/recording, test results including Tenant A vs B. |
| 2 — MAP & VALIDATE | Canonical Patient; AI/deterministic mapping suggestions and human review; FHIR R4 Patient preview; SATUSEHAT-aware deterministic validation using recorded rule versions. | G2 artefacts, valid/invalid/missing/duplicate fixtures and validation results. |
| 3 — APPROVE, SEND & MONITOR | Approval workflow; backend OAuth2 configuration; verify Organization ID/scope; conditional MPI/master lookup; approved Sandbox submission only if permitted; actual response/error; monitor/audit/demo. | G3/G4 artefacts; real result or a specific provider/prerequisite blocker and labelled simulation. |

## 4. Deployment topology and configuration

The target is Windows localhost using a lightweight frontend/backend and SQLite or PostgreSQL only after inspecting the actual repository. Docker and a large local model are not assumptions. External integrations run only from the backend. Environment configuration uses placeholders in `.env.example`; secret values never enter UI, client bundles, logs, committed files, screenshots, or demo narration.

Each tenant has distinct server-side authorization context and approved Organization ID. A credential pair must not be assumed to authorize another clinic or Organization. Localhost access is a hackathon environment, not production authorization.

## 5. Dependencies and go/no-go checks

| Dependency | Owner | Go condition | Fallback |
|---|---|---|---|
| Actual repository and backup | Team | Path, revision and baseline verified | Do not recreate code; record OP-01. |
| Node/npm/Python toolchain | Team | Versions compatible with existing project | Follow project lockfiles; no stack rewrite. |
| Synthetic fixtures | Data steward | Clearly non-identifiable; expected outcomes versioned | Use minimal synthetic fixture only. |
| SATUSEHAT guide/profile/rules | Interoperability lead | Currentness checked and rule source/version recorded | Validate only known deterministic checks; show gap. |
| Sandbox OAuth2 / Organization / scope | Tenant admin | Verified per tenant before send | Show blocked state; no synthetic success. |
| AI provider or local model | Product/engineering | Privacy-safe and mode disclosed | Deterministic/mock suggestion clearly labelled. |

## 6. Deployment procedure

1. Record release candidate commit, migration version, dependency lockfile and reference-rules version.
2. Run automated checks in 04; scan configuration for secret leakage; confirm only synthetic fixtures.
3. Back up the local database and retain immutable source/batch/audit evidence.
4. Apply versioned migrations; start localhost services; perform smoke test as Tenant A and Tenant B.
5. Demonstrate upload through validation. Enable SEND only after G3 authorization checks and human approval.
6. Capture versioned demo evidence: input hash, mapping/approval version, validation report, outbound attempt/correlation ID, raw response access-controlled, monitor state and audit timeline.

## 7. Rollback and incident policy

* Stop external sends immediately by disabling integration configuration; revoke/rotate affected secret through the approved secret process.
* Roll back application to prior known-good release and database only using verified migration/backup procedures; never delete immutable source or audit records to conceal a failed release.
* Mark in-flight transaction `unknown`/`requires reconciliation` until actual provider state is established; never retry blindly.
* Preserve minimum necessary diagnostic evidence without tokens, NIK, or patient identifiers. Record incident actor/time/tenant/effect/remediation.

## 8. Demo script and evidence pack

Show a synthetic upload; SCAN issues; rationale/confidence-labelled mapping; human edit/approval; canonical/FHIR preview; validation success and a negative validation; a cross-tenant denial; then either (a) authorized Sandbox request and actual response or (b) the exact unavailable prerequisite and a clearly separate simulated branch. Close with audit/monitoring evidence and the stated limitations.

## 9. Release status vocabulary

| Label | Meaning |
|---|---|
| Implemented | Evidence exists in inspected code/runtime and applicable ATP test passed. |
| Simulated | No provider request was made; display is explicitly synthetic/mock. |
| Blocked | A named prerequisite prevents the operation; include owner/next action. |
| Planned | Baseline design only; no implementation claim. |

This baseline does not certify current app-feature or deployment status; certification requires the gate evidence defined above.
