# SATUCORE Patient Workflow — Approved UI Baseline

**Baseline ID:** SATUCORE-PATIENT-UI-BASELINE-2026-12-02  
**Approval recorded:** 2026-12-02 22:39:57 Asia/Jakarta (UTC+07:00)  
**Evidence captured:** 2026-12-02 22:35:04 Asia/Jakarta (UTC+07:00), from the supplied screenshot filename `screencapture-localhost-5173-2026-12-02-22_35_04.png`  
**Status:** USER-APPROVED UI/BEHAVIOR FREEZE — preserve as-is unless the user explicitly requests a change.

## Approval and change-control instruction

The user explicitly approved the Patient workflow as shown and stated: “perfect now works perfectly the button behavior the information UI and the approve button with patient workflow dont change anything.”

Treat the screenshot-visible UI, information hierarchy, button behavior, and Patient workflow as the approved baseline. Do not redesign, rename, remove, reorder, restyle, or change the behavior of these elements without explicit user authorization. Do not use this baseline as permission to make unrelated fixes or refactors.

## Approved workflow behavior visible in evidence

- Patient workflow stages are shown as Upload → SCAN → MAP → Review → Validate → Approval → Send & monitor.
- The MAP step shows four approved source-to-FHIR mappings, including `Administrative Gender` → `gender`.
- The FHIR & validation screen presents Patient resource preview and validation information.
- The source-record panel lists the two synthetic records:
  - BIMA — `DEMO-MRN-102`
  - HANA — `DEMO-MRN-108`
- The selected HANA preview visibly shows:
  - Patient name: DEMO PATIENT HANA
  - MRN: DEMO-MRN-108
  - Date of birth: 1990-09-21
  - Administrative gender: female
- The FHIR Patient panel is marked as a local draft and says it has not been submitted.
- The screen shows the `Approve & Save Canonical Patient` action. The user approved the button/workflow behavior and UI; the screenshot does not prove that this action was clicked or that a canonical Patient was saved.
- The screen shows NIK missing and phone number optional. Preserve these displayed states and their existing handling; do not silently fill missing values.
- The screen simultaneously labels the Patient Draft as `VALIDATED · revision 3` and the Validation results panel as `NOT RUN`. Preserve this observed distinction. Do not claim a new deterministic validation run occurred from this screenshot.
- No SATUSEHAT request or submission is shown or authorized by this baseline.

## Evidence limits — do not overstate

- **VERIFIED from screenshot:** HANA's displayed normalized gender is `female`; the Administrative Gender mapping is displayed as correct; both source records are listed with `VALIDATED` badges.
- **Not verified in this screenshot:** BIMA's FHIR JSON gender value. BIMA is listed as validated, but HANA is the selected record and only HANA's Patient summary is visible.
- **Not verified in this screenshot:** a fresh deterministic validation run, canonical Patient save, approval transaction, or SATUSEHAT Sandbox/Production submission.
- The screenshot is UI evidence supplied in the conversation; it is not a browser automation report, CI result, or independent runtime test report.

## Exact technical references at freeze

### GitHub

- Authoritative repository: `SakTunggalMandiriJaya/ibm-bob-satucore`
- Default branch: `main`
- `main` HEAD observed during freeze recording: `847788d95ed97f74d689f638797c7128c21f331b`
- Separate focused header-recognition fix branch: `fix/administrative-gender-header-only-2026-12-02`
- Fix commit: `70e6211522036a8075c6843eab7e7422d682c7da`
- Exact fix scope: one-line change in `satucore-recovery/src/App.tsx` so the header matcher recognizes `administrativegender` as the `gender` field.
- That fix branch is separate from `main`; this baseline record does not merge it or claim it is deployed to the user's local workspace.

### Supabase

- Authoritative project: `vffribtxjxzkydfwrqre` (Hackathlon Project)
- Region: `ap-northeast-1`
- Project status observed: `ACTIVE_HEALTHY`
- PostgreSQL major version observed: 17
- Latest migration recorded at freeze: `20261202151455` — `fix_patient_mapping_snapshot_dash_encoding`
- Relevant existing structures inspected read-only include `audit_logs`, `field_mappings`, `mapping_approvals`, `patient_drafts`, `patient_draft_revisions`, and `patient_draft_validation_reports`.
- No Supabase schema, data, policy, function, migration, or deployment was changed to create this baseline.
- No separate milestone table was found/created. This GitHub document is the durable master record and references the live Supabase project/migration snapshot; it is not a claim that a matching row was written into the operational database.

## Freeze rules

1. Preserve the approved UI, information, button behavior, and Patient workflow exactly as evidenced.
2. Any future requested change must identify its exact scope and must not silently alter this baseline.
3. Inspect current GitHub branch/commit and live Supabase state before resuming work; do not assume this snapshot is still the latest runtime state.
4. Keep source data, canonical Patient, FHIR R4 preview, validation evidence, human approval, and outbound submission as distinct states.
5. Do not claim canonical save, successful validation, or SATUSEHAT transmission without corresponding runtime/database/API evidence.
6. Use synthetic data for demonstrations. Do not expose identifiable patient data or NIK to cloud AI.
7. This is a behavior freeze, not a declaration that all SATUSEHAT integration phases or the overall MVP are complete.

## Resume point

Resume from the user-approved Patient workflow UI baseline dated 2026-12-02. First re-check the current local workspace/runtime and Git branch; then inspect the relevant Supabase records read-only. Do not change the approved behavior unless explicitly instructed.


---

# Milestone 2 — Patient Canonical Approval State and Overview

**Baseline ID:** SATUCORE-PATIENT-CANONICAL-STATE-2026-12-02  
**Recorded:** 2026-12-02 22:54:46 Asia/Jakarta (UTC+07:00)  
**Evidence:** User-supplied screenshot `image(20261202-154231).png`  
**Status:** USER-APPROVED REFERENCE — preserve the behavior and screen state shown; do not change without explicit instruction.

## Screenshot-observed state

The selected patient is **DEMO PATIENT BIMA**, MRN **DEMO-MRN-102**.

The Patient workflow header shows these stages with green completion indicators:

- Upload
- SCAN
- MAP
- Review
- Validate
- Approval

The final **Send & monitor** stage remains grey/inactive.

The header status reads **CANONICAL PATIENT · NOT SUBMITTED TO SATUSEHAT**. The explanatory text states that this Patient is already canonical and that the FHIR resource is prepared locally and has not been submitted to SATUSEHAT.

The Overview cards show:

- Imported records: **2**
- Data quality flags: **0**
- Mappings approved: **4 of 4 source fields**
- FHIR validated: **1** (local checks passed)

## Dashboard pipeline observation — investigation pending

The Processing pipeline panel displays:

- SCAN as completed
- MAP as step 02
- VALIDATE as step 03 and visually highlighted
- APPROVAL as step 04
- SEND as step 05
- MONITOR as step 06
- Overall indicator: **IN PROGRESS**

This is the minor UI/state consistency issue the user has asked to investigate only after testing another CSV. Preserve this screenshot as the reference. Do not change pipeline labels, step progression, counts, status derivation, or workflow behavior before that investigation is requested.

The top Patient workflow header and Overview Processing pipeline may be representing different scopes or state models; that is **INFERRED, not confirmed**. Do not assume a root cause from the screenshot alone.

## Evidence boundaries

- **VERIFIED from screenshot:** BIMA is selected; the workflow header displays completed Approval; the status says canonical and not submitted; the Overview reports 2 imported records, 0 data quality flags, 4/4 mappings approved and 1 FHIR validated; the Processing pipeline is marked IN PROGRESS with VALIDATE highlighted.
- The screenshot does not independently prove the database contents of the canonical Patient, the exact approval audit event, or an outbound SATUSEHAT transaction.
- No SATUSEHAT Sandbox or Production submission is claimed. The visible status explicitly says not submitted.
- The screenshot is UI evidence, not an independent automated test or backend audit report.

## User's next test and investigation order

1. User will import and test another CSV file to check whether the Patient workflow behaves consistently.
2. Do not modify the approved Patient workflow while this test is in progress.
3. After the user provides the result/evidence, investigate the Overview Processing pipeline discrepancy read-only first.
4. Propose the smallest targeted correction only after identifying the actual state source and transition logic. Do not implement without explicit authorization.

## Freeze instruction

This milestone supplements and does not replace **SATUCORE-PATIENT-UI-BASELINE-2026-12-02** above. Both are part of the master reference. Preserve the approved Patient workflow UI, information, buttons and behavior. No application code, Supabase schema/data/functions/policies/migrations, deployment, or workflow behavior was changed when recording this milestone.
