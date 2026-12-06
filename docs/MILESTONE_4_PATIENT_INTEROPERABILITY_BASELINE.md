# Milestone 4 — Patient Interoperability Integration

**Status:** PREPARATION / BASELINE CAPTURE IN PROGRESS  
**Date:** 2026-12-06  
**Authoritative repository:** `SakTunggalMandiriJaya/ibm-bob-satucore`  
**Authoritative Supabase project:** `vffribtxjxzkydfwrqre`  
**Primary local workspace:** `satucore-remote-check`

## Purpose

Milestone 4 synchronizes the existing SATUCORE frontend and backend for the patient interoperability workflow. It must preserve the approved Patient workflow UI and existing backend security controls.

Target workflow:

`SCAN → MAP → VALIDATE → HUMAN APPROVAL → SEND → MONITOR`

The milestone does not replace existing EMR/SIMRS, LIS or RIS systems.

## Pre-integration GitHub restore point

A protected-by-convention restore branch has been created:

- Branch: `baseline/milestone-4-pre-integration-2026-12-06`
- Captured source commit: `ab8bc64fa2eddc534f8a2c66bbc65427ec2759da`
- Commit message: `Wire Settings to SATUSEHAT facility preflight`

This branch is intended to remain unchanged as the remote source restore point. Do not use it as the implementation branch.

A separate documentation branch is being used for this milestone record:

- Branch: `docs/milestone-4-baseline-plan-2026-12-06`

**Important:** this GitHub restore point captures the remote repository commit only. It does not yet prove that the local `satucore-remote-check` workspace, its untracked files, or its uncommitted changes have been backed up. Local backup and hash verification remain pending.

## Verified pre-integration findings

### Frontend

Remote inspection of `src/App.tsx` and `src/lib/workflow.ts` found the existing upload, SCAN, mapping review, local FHIR R4 structural validation, canonical Patient draft persistence and facility-preflight invocation.

The inspected frontend does not yet invoke `satusehat-patient-submit`. Local structural validation does not assert complete SATUSEHAT profile conformance.

### Backend

The live Supabase project has an active `satusehat-patient-submit` Edge Function (version 13, JWT verification enabled). The function enforces authenticated user and tenant membership, approved Patient resource and matching approval/payload hash, facility and Sandbox connection prerequisites, idempotency, actual SATUSEHAT Patient POST, transaction recording and audit.

The existence of the backend function is not proof that the frontend SEND journey is integrated or that a Sandbox Patient was submitted.

### Facility preflight

The facility-preflight response parsing defect was investigated separately. A candidate Lambda patch was prepared and tested offline. Deployment must be verified by deployed Lambda code hash and runtime evidence; do not infer deployment from patch preparation or authorization.

## Baseline and rollback requirements

Before implementation begins:

1. Record local workspace path, Git root, branch, commit, remotes and working-tree status.
2. Preserve all tracked, modified, untracked and ignored project files in a dated local archive. Do not clean, reset, stash, checkout over, or overwrite the workspace.
3. Record the exact remote GitHub commit and keep the restore branch unchanged.
4. Record Supabase project ID, deployed Edge Function names/versions/JWT settings and migration history. Take an appropriate database backup before any database mutation.
5. Record AWS facility-preflight Lambda configuration and deployed code hash; retain the known-good original ZIP and configuration for rollback.
6. Record the current UI baseline and relevant workflow tests, including CSV gender handling, Run Validation action semantics, approval state and status/tab consistency.

## Implementation scope

- Reconcile the local workspace with the authoritative GitHub repository and branch without discarding local work.
- Compare frontend request/response contracts with live Edge Function inputs, authorization and persistence requirements.
- Make the smallest safe frontend/backend integration changes on a separate implementation branch.
- Preserve original source data and lineage; keep source, normalized Patient, FHIR resource and outbound payload distinct.
- Keep deterministic validation and FHIR generation separate from AI suggestions.
- Require human approval of the exact resource and payload before SEND.
- Use synthetic data for demonstrations and testing.
- Do not send Patient data until Sandbox prerequisites, facility authorization, exact synthetic identity and user approval of the specific submission are confirmed.
- Verify actual API response, transaction/idempotency record, submitted resource state and audit event.

## Exit criteria

Milestone 4 is not complete until:

- Local workspace and remote source are reconciled and restore points are verified.
- Frontend and backend contracts are aligned.
- Existing UI and validation regressions are tested.
- The synthetic Patient journey passes SCAN, MAP, VALIDATE and human approval.
- A specifically approved Sandbox submission returns an actual SATUSEHAT response.
- Monitoring, transaction idempotency, audit and tenant isolation are verified.
- Rollback instructions and evidence are recorded.

## Current status / evidence boundary

**VERIFIED:** remote GitHub commit and restore branch created; frontend/backend gap identified by remote source inspection; live Supabase submission function and its safeguards inspected.

**PENDING:** local workspace archive and hash; local-to-remote reconciliation; final baseline freeze; frontend/backend patch; end-to-end Sandbox submission.

**NOT CLAIMED:** no Patient submission, no database mutation, no frontend integration patch, and no confirmed Lambda deployment as part of this baseline capture.
