# Live Supabase baseline — satusehat-patient-submit v13

**Source:** Supabase project `vffribtxjxzkydfwrqre`, Edge Function slug `satusehat-patient-submit`, live version **13**.  
**Retrieved:** 2026-12-08.  
**Repository branch:** `fix/mpi-aws-egress`.  
**Purpose:** Preserve the exact live source before refactoring its SATUSEHAT network calls behind AWS.

This folder is an immutable reference snapshot, not a deployable target. The production/live function remains unchanged. The source contains direct SATUSEHAT OAuth and FHIR Patient POST calls; these must be replaced in the working function by an AWS bridge while retaining the authorization, exact-resource approval, payload integrity, facility scope, idempotency, transaction, audit, and reconciliation safeguards.

Do not deploy this snapshot. Do not copy it over a newer live version without a fresh comparison.
