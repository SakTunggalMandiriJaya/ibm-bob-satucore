# SATUSEHAT MPI — Synthetic NIK Guard

SATUCORE may retain synthetic patient records for local workflow demonstrations, but known placeholder NIK values must not be sent to SATUSEHAT MPI.

## Guarded placeholder pattern

The current synthetic dataset uses a 16-character value consisting of 15 leading zeroes followed by one digit. This is a fixture value, not a usable patient NIK.

The authenticated `satusehat-mpi-lookup` Edge Function rejects this pattern before contacting the AWS MPI bridge. The rejection is recorded as a sanitized audit event; the NIK value is not written to logs or audit metadata.

## Existing IHS links

For records imported from `satucore_synthetic_patients_indonesian_names.csv` with this placeholder pattern:

- Keep the existing IHS identifier and source lineage.
- Downgrade its `verification_status` to `unverified`.
- Record the status change in the tenant audit trail without storing the NIK or IHS value in audit metadata.
- Show `SYNTHETIC NIK · NOT VERIFIED` in Patient Records rather than a green Verified indicator.

No patient, source row, identifier value or historical audit event is deleted.

## Boundary

This is a targeted synthetic-fixture guard, not a complete NIK validity or Dukcapil verification algorithm. A syntactically valid 16-digit value is not, by itself, proof of patient identity. MPI lookup, human confirmation and source-demographic review remain distinct controls.
