# SATUCORE — Technical Architecture

| Field | Baseline |
|---|---|
| Document ID | SATUCORE-03-ARCH |
| Version / status | 0.1 / Proposed architecture; not an implementation certification |
| Date | 27 November 2026 (Asia/Jakarta) |
| Product workflow | SCAN → MAP → VALIDATE → HUMAN APPROVAL → SEND → MONITOR |

## 1. Architecture objective

This is a lightweight, Windows-localhost architecture for the PRD Patient-first MVP. Choose framework, database and libraries only after locating the existing repository; do not recreate a parallel product. The baseline requires a frontend, authenticated backend, tenant-scoped database, file storage, deterministic transformation/validation service, AI-provider abstraction, and backend-only SATUSEHAT adapter.

```
Synthetic CSV/XLSX → Ingest + immutable source store → SCAN/profile
                                             ↓
             Human-reviewed versioned mapping ← AI/rules suggestion service
                                             ↓
Canonical Patient → FHIR R4 Patient → deterministic SATUSEHAT-aware validation
                                             ↓
                              human approval / immutable audit
                                             ↓
                   backend-only adapter → Sandbox (conditional)
                                             ↓
                            monitoring / remediation / audit
```

## 2. Trust boundaries and tenant isolation

Browser requests carry an authenticated identity; the backend resolves its tenant and role and applies both on **every** query and command. Client-supplied tenant IDs are never authorization. The tenant predicate applies to users, organizations, files, batches, source rows, profiles, findings, mappings, canonical/FHIR artefacts, approvals, transactions and audit events.

File/object paths include opaque tenant/batch context and are authorized before retrieval. Database unique keys and foreign keys include tenant context where appropriate. Background work and integration calls inherit an explicit authenticated tenant context; an unscoped job fails closed. Audit events are append-only and visible only to the authorized tenant/platform role.

## 3. Data model and lineage

| Entity | Required content / invariant |
|---|---|
| Tenant, User, Role, Organization authorization | Independent clinic, role membership, approved Organization IDs; vendor is not the clinic Organization. |
| SourceFile, IngestionBatch, SourceRow | Immutable binary/source values, hash, uploader/time, schema/profile version and tenant. Never overwrite. |
| ScanFinding | Category (identity/structure/terminology/completeness/document), severity, evidence and remediation state. |
| MappingVersion, MappingDecision | Source field to canonical/FHIR path, rationale, confidence, evidence, author/reviewer and accepted/rejected/edited status. |
| CanonicalPatient, NormalizationResult | Separate normalized result linked to exact source/mapping version; no silent source mutation. |
| FhirArtifact, ValidationRun | Serialized preview, FHIR/R4 and SATUSEHAT rule-set/version, check results and timestamp. |
| Approval, SubmissionTransaction, AuditEvent | Exact approved artefact/version; actor/time; request correlation; real response/error; append-only timeline. |

The canonical model reserves stable relation keys for the longitudinal resources listed in PRD section 7. Patient is the only complete MVP domain.

## 4. Deterministic domain services

Normalization, canonical conversion, FHIR construction, validation, authorization, submission eligibility and audit writing are deterministic backend code. Validation is layered:

1. Required/source structural checks and safe normalization.
2. FHIR R4 resource shape and internal references.
3. Applicable SATUSEHAT Patient profile/rules with explicit version/source.
4. Identifier, date, terminology and reference checks.
5. Submission readiness: tenant Organization authorization, human approval and integration configuration.

Rule failure messages retain path/rule source/remediation. Generic FHIR success cannot be presented as SATUSEHAT conformance. Do not hard-code invented endpoints, profiles, codes, request parameters or response contracts; verify the current official specification before implementation.

## 5. AI service boundary

An adapter accepts a de-identified schema/sample only when allowed by policy and returns suggestions: candidate field role/path, confidence, rationale/evidence and provider/mode. It cannot write approved mappings, canonical records, validation results, approvals or submissions. All suggestions require review, are versioned, and are auditable when accepted/rejected/edited.

For this hackathon, no local model is available in the supplied baseline. The default design is deterministic heuristics or transparent `mock` mode, not an unlabelled claim of AI execution. Never send real patient data, NIK or identifiable clinical data to cloud AI.

RAG/CAG is deliberately out of the Day 1–3 critical path. The required retrieval layer is a deterministic, versioned rules/terminology catalogue with explicit source, version and path binding. If a later RAG/CAG assistant is introduced, it is read-only, source-citing and tenant-safe; it cannot validate, approve, merge identity, or send records.

## 6. External integration boundary

| Service | Adapter behaviour |
|---|---|
| SATUSEHAT Sandbox/OAuth2 | Backend only; secret never leaves server; verify tenant-specific Organization ID/scope before request; store redacted correlated actual outcome. |
| MPI v2.1 | Explicit search/match/IHS confirmation workflow. It does not create/update FHIR Patient and does not establish KYC. Ambiguity queues human identity review. |
| Master Wilayah v1.1 | Authoritative lookup; unknown code remains unresolved, never fabricated. |
| MSI v2.4.1 | Facility/master-sarana lookup, not FHIR Organization or territory lookup. |
| KYC v6.4 / failure guide | Out of MVP: separate Mobile verification. A code/request is not verification; failed vs invalid must be distinguished. |
| SSRME v2.0 | Out of MVP: separate consent-based medical-record access/link integration with documented prerequisites. |

Outbound requests are permitted only from the `approved + validation-passed + integration-authorized` state. Timeouts/5xx/network errors record failure/unknown and remediation; they are not turned into success. Retrying needs idempotency/correlation and explicit reconciliation design.

## 7. Security controls

Authentication and role authorization; server-side tenant predicates; secret injection outside source control; least privilege; redacted logs; synthetic-only demo data; CSRF/session protections appropriate to the actual framework; upload size/type/content controls; dependency hygiene; and append-only audit are minimum controls. Production deployment and real-data processing are disabled pending separate authorization and security review.

## 8. Reference implementation sources

The supplied sources include MPI v2.1 (23 Oct 2023), Master Wilayah v1.1 (13 Mar 2024), MSI v2.4.1 (6 Feb 2024), KYC v6.4 (May 2025), SSRME v2.0 (1 Sep 2026), Terminology Appendix v12.0 (31 Oct 2026), LOINC playbook v1.1, and terminology workbooks. Workbook columns include code/display/system/version fields and, depending on domain, LOINC component/property/timing/system/scale/method, UCUM units, body site, answer lists, and ICD-9-CM-to-KPTL mapping. They inform reviewed mapping/validation; they are not evidence that all domains are implemented.

## 9. Architecture decisions pending repository inspection

Database selection (SQLite/PostgreSQL), framework, session mechanism, file-store implementation, migration tool, current FHIR profile package, current Sandbox contract and deployment ports are unresolved. Record the selected decision, source/version and consequence in the repository when OP-01–04 close.
