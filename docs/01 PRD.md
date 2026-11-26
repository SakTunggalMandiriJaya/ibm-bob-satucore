# SATUCORE — Product Requirements Document (PRD)

| Field | Baseline |
|---|---|
| Document ID | SATUCORE-01-PRD |
| Version / status | 0.1 / Hackathon baseline — proposed, not implementation evidence |
| Date | 27 November 2026 (Asia/Jakarta) |
| Scope | Patient-first, synthetic-data, three-day localhost MVP |
| Companion documents | 02 RDP, 03 Technical Architecture, 04 Acceptance Test Plan |

## 1. Product decision and non-claim

SATUCORE is Andalan AI's readiness layer for legacy EMR/SIMRS/LIS/RIS data. It connects to existing systems; it does not replace them. The MVP demonstrates one governed Patient journey:

`SCAN → MAP → VALIDATE → HUMAN APPROVAL → SEND → MONITOR`.

This baseline is a specification only. The initial source-bundle workspace contained no application repository; a separate recovered repository was subsequently identified for document reconciliation. This document does not independently verify or claim any application capability, SATUSEHAT connectivity, approval, submission, response, or metric. Implementation status requires separately executed, versioned evidence.

## 2. Objective and success boundary

Using synthetic CSV/XLSX data, an authenticated clinic user can upload a patient extract, understand its quality and proposed mapping, review it, obtain a canonical Patient and FHIR R4 Patient preview, receive deterministic SATUSEHAT-aware validation results, explicitly approve it, and observe either a real authorized Sandbox result or a clearly labelled blocked/simulated outcome with audit evidence.

SATUCORE may support completeness and claims-readiness assessment, but it must not adjudicate claims, promise acceptance, automated COB, or faster reimbursement. “Valid” means the documented checks passed; it never guarantees downstream acceptance.

## 3. Actors and roles

| Role | Permitted responsibility |
|---|---|
| Tenant administrator | Manage own clinic organization, users, roles, approved Organization IDs and settings. |
| Data steward | Upload synthetic files, view profile/SCAN results, review and approve mapping. |
| Clinical/identity reviewer | Resolve ambiguous identity and approve exceptions; no automatic patient merge. |
| Submission approver | Approve a specific validated submission; distinct audit event. |
| Platform operator (Andalan AI) | Operate platform with least privilege; is not a universal clinic Organization. |

Every read and write is tenant-scoped on the server. A user from Tenant A must never enumerate, read, modify, approve, submit, or audit Tenant B data.

## 4. MVP functional requirements

| ID | Requirement | Day / acceptance reference |
|---|---|---|
| PRD-01 | Authenticate users and authorize tenant/role server-side. | D1; ATP SEC-01–03 |
| PRD-02 | Upload a CSV/XLSX synthetic patient extract; retain an immutable original plus file hash, tenant, uploader, time and batch ID. | D1; ATP ING-01–04 |
| PRD-03 | Preview/profile schema, rows, missingness, duplicate candidates, identity/format/terminology/document issues without altering source. | D1; ATP SCAN-01–05 |
| PRD-04 | Suggest field meanings and source-to-canonical/FHIR mapping with evidence, confidence and provider/mode label. | D2; ATP MAP-01–04 |
| PRD-05 | Keep source values, normalized values, AI suggestions, human decisions, mapping version and lineage separately. | D2; ATP LIN-01–03 |
| PRD-06 | Create canonical Patient only from approved mapping/normalization; preserve relationship-ready keys for later resources. | D2; ATP PAT-01–03 |
| PRD-07 | Produce an inspectable FHIR R4 Patient preview and run deterministic generic-FHIR plus SATUSEHAT-profile/terminology checks using a versioned rule source. | D2; ATP VAL-01–06 |
| PRD-08 | Require a human approval event before any external request. Invalid, unapproved, ambiguous, or cross-tenant records cannot send. | D3; ATP APR-01–04 |
| PRD-09 | Backend-only Sandbox integration: verify configured tenant Organization ID/scope, optionally perform MPI/master-data lookup, submit only when authorized, then persist actual response or actual blocker. | D3; ATP INT-01–06 |
| PRD-10 | Monitor transaction state, validation errors, remediation status and audit events. “Simulation” must never appear as success. | D3; ATP MON-01–03 |

### Required screens

Login/onboarding; tenant dashboard; organization/user/role management; ingestion and preview; SCAN results; mapping review; MPI/identity review; canonical/FHIR preview; validation; approval; SATUSEHAT settings; transactions; audit. Dashboard metrics must be derived from recorded data, not placeholders labelled as results.

## 5. Deterministic workflow and state model

1. **SCAN:** preserve upload; profile columns and data quality; create findings.
2. **MAP:** create versioned, non-binding mapping suggestions. A human accepts, edits, or rejects them.
3. **VALIDATE:** normalize deterministically and validate generic FHIR R4, current approved SATUSEHAT profile/rules, identifiers, terminology, dates and references. Record rule-set versions.
4. **HUMAN APPROVAL:** named reviewer approves the exact record/mapping/rule version. Any material edit invalidates prior approval.
5. **SEND:** only an approved valid record can be sent, backend-only, under that tenant's verified credentials and Organization ID.
6. **MONITOR:** record queued/blocked/sent/responded/failed state, response correlation and remediation. Store real response facts; no invented API result.

## 6. Safety, privacy and AI governance

* Development/demo input is synthetic only. No patient data, NIK, or identifiable clinical data may be sent to cloud AI.
* Secrets and tokens are server-side secret-store/environment values; never browser payload, UI, log, source control, or audit detail.
* AI may interpret schema, classify documents, recommend mappings/terminology, flag identity conflicts and explain errors. It may not invent facts, diagnose, alter clinical findings, autonomously merge identity, adjudicate claims, or submit.
* If no local model/provider is available, use deterministic rules or a transparent demo provider abstraction and label its output `mock`/`simulated`.
* Production is disabled pending separate authorization. Apply UU PDP-aligned minimization, least privilege and auditability.

## 7. SATUSEHAT scope distinctions

| Capability | MVP status | Boundary |
|---|---|---|
| FHIR Patient | Planned core | Use applicable SATUSEHAT Patient profile; generic FHIR validity alone is insufficient. |
| MPI v2.1 | Planned conditional D3 lookup | Search/match and IHS confirmation; not Patient create/update and not KYC. |
| Master Wilayah v1.1 | Planned conditional reference lookup | Authoritative territorial lookup only; never invent a code. |
| MSI v2.4.1 | Planned conditional reference lookup | Facility/master-sarana lookup; distinct from Master Wilayah and FHIR Organization. |
| KYC v6.4 | Later phase | Separate SATUSEHAT Mobile profile-verification workflow; never infer verified from a generated/requested code. |
| SSRME v2.0 | Later phase | Separate consent/access/link integration; not FHIR submission. |
| KFA, claims, complete clinical domains | Later phase | Not part of Patient MVP. |

The architecture must retain longitudinal links for later Patient, Organization, Location, Practitioner, Encounter/EpisodeOfCare, Condition, Observation, ServiceRequest, Specimen, DiagnosticReport, ImagingStudy, DocumentReference, Composition, Medication, Procedure, CarePlan and AllergyIntolerance. Their end-to-end functionality is not claimed by this MVP.

## 8. Mandatory hackathon deliverables vs later phase

**Mandatory:** controlled baseline; synthetic source file; tenant/role design; ingest/profile/SCAN; reviewed mapping; canonical and FHIR Patient preview; deterministic validation; approval gate; audit/monitoring; negative, duplicate, API-failure and cross-tenant evidence; honest Sandbox decision/result.

**Later phase:** production release; real data onboarding; complete KYC/SSRME/KFA; full clinical-resource coverage; claims adjudication; multi-facility credential sharing; local large-model operation; any promise of payer outcome.

**RAG/CAG boundary:** a full retrieval-augmented or context-augmented generation service is not a mandatory three-day deliverable. The MVP instead needs deterministic, versioned lookup of approved rule/terminology sources. A later read-only RAG/CAG assistant may help users locate source passages, but it must cite retrieved versioned sources, remain tenant-safe, never process real patient data in a cloud model, and never replace deterministic validation or human approval.

## 9. Traceability and source basis

| Source | Use in this baseline |
|---|---|
| `sources/Poroposal IBM BoB.pdf` (7 pp.) | Product positioning; five-stage readiness workflow; synthetic/pseudonymous illustrative data only. |
| MPI ReST API v2.1, 23 Oct 2023 | MPI boundary and conditional lookup. |
| Master Wilayah ReST API v1.1, 13 Mar 2024 | Territorial reference boundary. |
| MSI ReST API v2.4.1, 6 Feb 2024 | Facility reference boundary. |
| KYC implementation v6.4, May 2025; KYC failure guide v1.0, 29 Jul 2024 | Separate KYC prerequisites and failure handling. |
| Terminology appendix v12.0, 31 Oct 2026 | Versioned terminology rules by FHIR path. |
| LOINC playbook v1.1 (2022) and supplied terminology workbooks | Mapping reference catalogue; suggestions require review. |
| SSRME v2.0, 1 Sep 2026 | Separate consent-based RME integration boundary/prerequisites. |

Official references must be checked for newer versions before implementation; this document records supplied versions, not a claim that they remain current.

## 10. Open prerequisites and decisions

| ID | Status | Needed before |
|---|---|---|
| OP-01 | Blocked | Locate the actual `C:\Users\Lenovo\ibm-bob-satu-sehat` repository and known-good backup; reconcile this baseline there. |
| OP-02 | Unverified | Decide SQLite versus PostgreSQL after repository inspection. |
| OP-03 | Unverified | Confirm current SATUSEHAT Sandbox endpoint/profile/rule package, access method, client credentials, tenant Organization ID and authorized scopes. |
| OP-04 | Unverified | Confirm authoritative test/synthetic dataset and expected Patient profile examples. |
| OP-05 | Unverified | Confirm IBM BoB event rules, judging rubric, submission format and deadline; none is inferred from the proposal. |
