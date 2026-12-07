# SATUCORE Patient backend delivery evidence — 2026-12-07

## Scope and source of truth

- Repository: `SakTunggalMandiriJaya/ibm-bob-satucore`
- Review branch: `fix/patient-submit-outcome-verified-20261207`
- Review PR: [#18 — Patient submission and backend hardening](https://github.com/SakTunggalMandiriJaya/ibm-bob-satucore/pull/18)
- Supabase project: `vffribtxjxzkydfwrqre`
- Local evidence: user-provided local source snapshots and logs were inspected. The actual `satucore-remote-check` directory was not mounted in this session; no claim is made that local files were modified.

## DOCUMENTED — official SATUSEHAT API

Source: [SATUSEHAT Patient API catalogue](https://satusehat.kemkes.go.id/platform/docs/id/api-catalogue/onboardings/apis/patient/), current catalogue page reviewed on 2026-12-07.

- Patient POST uses `application/json`.
- The Patient create examples use the official NIK identifier system `https://fhir.kemkes.go.id/id/nik`; a separate NIK-Ibu example exists.
- A successful POST response returns a Patient resource with an `id`; the catalogue's Patient table labels the corresponding value as the Nomor IHS. The integration must persist this returned value as the IHS number.
- Current SATUCORE implementation supports Patient NIK mapping. SATUSEHAT also documents NIK-Ibu for newborns, but that mapping is not implemented in this release and is rejected by the SEND preflight.
- Patient profile canonical used by the current project: `https://fhir.kemkes.go.id/r4/StructureDefinition/Patient`. The API examples include the unversioned canonical and, in one example, the `|4.0.1` version suffix; the SEND preflight accepts either form.
- The uploaded MPI REST API v2.1 guide and SSRME v2.0 guide describe separate MPI/medical-record workflows. SATUCORE keeps those separate from the FHIR Patient create request; the returned Patient ID is stored as the IHS number, while MPI and SSRME remain distinct downstream concerns.
- The uploaded MPI API v2.1 guide (2023) defines its own minimum fields for MPI registration, including gender and birth date in its NIK workflow. Those MPI-specific rules are not silently applied as FHIR Patient profile cardinalities. The current SATUSEHAT Patient StructureDefinition package was identified in the public `id-fhir` Simplifier project, but its full machine-readable profile was not retrieved in this session; therefore this work does not claim full profile conformance.

## VERIFIED — live Supabase observations (read-only)

- 46 Patient FHIR resources exist; 0 are approved.
- 0 approved submission-approval rows and 0 Patient-create transactions exist.
- None of the 46 persisted Patient FHIR payloads contains the SATUSEHAT NIK identifier.
- 26 canonical Patient records contain a source NIK; 30 Patient drafts have an approved `national_identifier` mapping.
- The synthetic import `SATUSEHAT Sandbox MPI Dummy Patients with Demo MRN.csv` belongs to `Synthetic Demo Clinic - CLINIC-001`.
- Source row 3 is profiled, has valid 16-digit NIK/MRN/name/birth-date/gender fields, has no duplicate MRN or NIK in the tenant or import, has no identity-review request, and is not yet linked to a canonical Patient. It is the selected synthetic candidate for the first post-patch validation run.
- The Sandbox connection is marked tested and its active organization has a SATUSEHAT Organization ID. Secret values and the Edge Function facility-scope secret were not read.
- The submission function expects `SATUSEHAT_VERIFIED_FACILITY_SCOPES` to be a JSON object keyed by tenant UUID, with an array of authorized SATUSEHAT Organization IDs for each tenant. Secret presence/content was not verified; the function will block SEND if the tenant/organization pair is absent.
- Each demo tenant currently has one active tenant member. The database maker-checker trigger requires a different active tenant member to approve the exact FHIR payload; a second reviewer is therefore required.
- `integration_transactions` currently grants authenticated INSERT/UPDATE/DELETE. The application reads this ledger; the Patient submission Edge Function writes with its server-side service-role client.
- `data_imports.processed_rows` differs from the count of `import_rows.processing_status='processed'` in 11 imports. The selected synthetic import has 2 processed source rows while its counter is 0.
- Supabase security checks report leaked-password protection disabled. Three SECURITY DEFINER RPCs are intentionally callable by authenticated users; their definitions check `auth.uid()` and active tenant roles, and anon EXECUTE is false. No permission change was made to those RPCs.

## IMPLEMENTED — review branch only

1. Patient FHIR generation emits the approved national identifier as an official SATUSEHAT NIK identifier and retains the local MRN and canonical source-NIK lineage.
2. Tests ensure an unapproved NIK mapping is not emitted and that NIK changes alter both input and FHIR payload hashes.
3. A database trigger requires the outbound Patient NIK to match the canonical source NIK.
4. SEND preflight requires the SATUSEHAT Patient profile in resource metadata and `meta.profile`, an official 16-digit Patient NIK, and a match against the tenant-scoped canonical Patient record.
5. Patient POST uses `application/json`; a non-empty returned Patient id is required for success.
6. Invalid 2xx responses, 5xx responses, and uncertain Patient POST network outcomes are placed in `reconciliation_required`; no automatic retry is allowed.
7. Transaction and audit persistence failures are returned explicitly, including after confirmed remote creation.
8. Proposed database migrations:
   - `20261207080000_guard_patient_fhir_nik_identifier.sql`
   - `20261207080100_transaction_ledger_client_read_only.sql`
   - `20261207080200_sync_data_import_processed_rows.sql`

## VERIFIED — automated checks

- GitHub Actions run `47756826875` passed.
- `npm test`: 96 tests passed across 8 files.
- `npm run build`: passed.

## NOT DONE / BLOCKED

- The review PR remains Draft and has not been merged.
- The three migrations have not been applied.
- The live `satusehat-patient-submit` Edge Function remains deployed at v13; the review-branch changes have not been deployed.
- No Patient submission approval exists.
- The current frontend `src/App.tsx` keeps Approval and Send & monitor disabled; it reads `integration_transactions` and invokes the connectivity test, but does not invoke `satusehat-patient-submit` or create a submission approval. This PR is backend/FHIR-generation work only; the SEND UI wiring remains separate.
- A second active reviewer must be added to the demo tenant to satisfy maker-checker approval.
- The selected row 3 still needs to be processed in the updated application, saved, validated, and persisted as a new canonical Patient/FHIR draft.
- The exact payload must be approved by a different authorized user before SEND.
- The first real Sandbox submission and returned IHS number have not been verified.

## Governance

No live database writes, migration applications, Edge Function deployments, PR merges, approval inserts, or Sandbox submissions were performed during this review.
