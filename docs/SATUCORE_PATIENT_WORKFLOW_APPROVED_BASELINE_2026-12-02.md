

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
