# SATUSEHAT Connectivity Function — Deployed Source Reconciliation

**Status:** RECOVERED SOURCE BASELINE — NOT DEPLOYED BY THIS CHANGE  
**Supabase project:** `vffribtxjxzkydfwrqre`  
**Function:** `satusehat-connectivity-test`  
**Deployed version inspected:** 31  
**Deployed source SHA-256 (Supabase metadata):** `d832dcee5b5f2202b0f0e9dedacfa1f2a1800cd9ecf5b7df2de5339c74af5caa`  
**Recovery branch:** `recovery/satusehat-connectivity-test-deployed-v31-20261228`  
**Base:** `main`

## Purpose

The deployed Edge Function v31 contained implementation that was absent from the repository's `main` source. This change restores the exact source files returned by the Supabase Edge Function inspection so that the repository can represent and review the deployed implementation.

## Recovered files

- `supabase/functions/satusehat-connectivity-test/index.ts`
- `supabase/functions/satusehat-connectivity-test/policy.mjs`\n- `supabase/functions/satusehat-connectivity-test/policy.test.mjs` (new regression tests)

The file contents were copied verbatim from the Supabase function inspection response for deployed version 31. No credentials, environment values, patient identifiers, or runtime database records were copied.

## Verified implementation differences from previous `main`

- Handles browser `OPTIONS` preflight with CORS headers.
- Uses a separate `policy.mjs` module for known actions, tenant membership validation, role-based action authorization, permitted identifier-system validation, and minimized Patient response summaries.
- Supports `patient_search_by_identifier` as a FHIR Patient identifier search action.
- Audits operations and checks audit persistence before returning results.
- Keeps Patient create/update operations disabled.
- Keeps facility scope explicitly `not_verified`; this is not proof of SATUSEHAT facility authorization.
- Minimizes Patient response content in the operation summary. In particular, it does not return the full FHIR `OperationOutcome.issue[].diagnostics` details for a failed Patient search.

## Important diagnostic limitation

The deployed response contract returns the upstream HTTP status and a minimized resource summary. For a failed FHIR search returning `OperationOutcome`, the summary does not preserve the provider's issue code, severity, or diagnostics. Therefore an HTTP 400 remains a provider rejection, not evidence that no Patient exists.

The recovery branch now adds a minimized OperationOutcome summary containing issue count, allow-listed severity and bounded issue code. Raw diagnostics are deliberately omitted because they may contain patient identifiers or credentials. This preserves useful error classification without exposing untrusted provider text. The upstream HTTP status remains authoritative; HTTP 400 is not interpreted as proof that a Patient does not exist.

## Safety and deployment boundary

- This is a GitHub source reconciliation only.
- No Supabase function deployment, secret/configuration update, database migration, or Patient submission was performed.
- Patient writes remain disabled in the recovered source.
- Do not merge or deploy until source review, automated tests, tenant-isolation review, and the diagnostic change are complete.
- Use synthetic identifiers only during validation. Never send NIK or other identifiable patient data to cloud AI.

## Verification still required

- Run formatting, type checks, and relevant Edge Function tests in the primary local workspace `satucore-remote-check`.
- Add automated tests for successful Bundle, empty Bundle, malformed response, and OperationOutcome HTTP 400.
- Add tests proving sensitive identifiers and diagnostics are redacted.
- Review role authorization and tenant ownership checks against the current database schema and RLS policies.
- Compare the local test result and final GitHub diff before any merge or deployment decision.
