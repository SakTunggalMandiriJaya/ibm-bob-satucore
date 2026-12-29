# SATUSEHAT Patient GET bridge contract

**Status:** implementation contract for PR #27; not a deployment record.  
**Scope:** read-only verification of an already-linked Patient IHS number in the facility's SATUSEHAT Sandbox.

## Authoritative API semantics

The current official SATUSEHAT Patient resource documentation states that:
- the Patient IHS number is the Patient resource ID obtained from MPI;
- the IHS number is represented by the identifier system `https://fhir.kemkes.go.id/id/patient-ihs-number`;
- Patient lookup is performed through the FHIR API using GET.

The supplied MPI REST API v2.1 (23 October 2023), section **Patient - Detail Data**, specifies GET on `/Patient/:id`, where `:id` is the Patient resource ID. The current Patient resource page is the controlling source for the IHS-to-Patient-ID relationship.

## Required outbound request

- Method: `GET`
- Path: `/fhir-r4/v1/Patient/{patient-ihs-number}`
- Host: selected facility's configured SATUSEHAT Sandbox API host, pinned/allow-listed by the AWS bridge configuration.
- Authorization: Sandbox OAuth access token obtained server-side using the selected facility's credential references.
- Redirects: reject; do not forward credentials to another host.
- Timeout and response-body size: bounded.
- No NIK, local MRN, or patient demographic payload is sent to SATUSEHAT for this detail read.

The IHS number must be validated against the expected SATUSEHAT IHS identifier format before constructing the path. URL-encode or safely path-segment encode the identifier; never concatenate untrusted input into an arbitrary URL.

## Authorization and tenant boundary

The authenticated Supabase Edge Function remains the user-facing entry point with `verify_jwt=true`. Before signing a short-lived AWS assertion, it must:
1. validate the caller's JWT and active tenant membership;
2. load the Patient by both `patient_id` and `tenant_id`;
3. require the requested IHS value to equal that Patient's canonical, locally approved `patient-ihs-number` identifier;
4. require exactly one active, tested Sandbox connection for the Patient's own organization;
5. verify the facility is active and has its SATUSEHAT Organization ID;
6. resolve credentials only from server-side secret references;
7. bind the assertion to user, tenant, local organization, SATUSEHAT Organization ID, Patient ID, IHS hash, credential fingerprint, operation/purpose, short expiry and unique `jti`.

The AWS API Gateway route must retain its custom authorizer. The Lambda must independently validate the signed assertion and match all tenant/facility/Patient/credential context to the request. Replay protection must be atomic.

## Response handling

- Accept only a successful FHIR Patient resource with `resourceType === "Patient"`.
- Require `id` to equal the requested IHS number.
- Treat 404 as not found; 401/403 as authorization/configuration failure; 429 and 5xx as retryable provider failures subject to bounded retry policy; malformed or oversized responses as invalid upstream responses.
- Do not interpret a Bundle search result as the result of this detail-read operation.
- Return only the minimum fields needed for a local comparison: Patient ID, active status, one unambiguous official name, birth date, administrative gender and lastUpdated where available.
- Do not return NIK, full address, telecom, or the full FHIR resource to the browser.
- Never log access tokens, assertions, NIK, full IHS values, or full Patient resources.

## Local comparison and human decision

The Supabase function compares the returned Patient's name, birth date and gender against the local canonical Patient. The result is one of:
- `match_confirmed`
- `mismatch`
- `insufficient_data`
- `not_found`
- `manual_review`

A remote match is evidence for review only. It must not automatically create, replace, merge, or persist an IHS identifier. A separate explicit human approval is required for any identity-linking write, with actor, tenant, Patient, facility, outcome and timestamp audited. Audit metadata must not contain raw NIK or IHS values.

## Acceptance tests

1. Correct IHS requests exactly `GET /fhir-r4/v1/Patient/{IHS}`.
2. No query-string search is used for this detail-read action.
3. IHS malformed, blank, wrong canonical local IHS, or wrong Patient/tenant is rejected before AWS.
4. Missing/inactive membership, facility, tested Sandbox connection, Organization ID or credential reference is rejected.
5. Wrong assertion purpose, expired assertion, tenant/facility/Patient/credential mismatch and replay are rejected by AWS.
6. 200 response with matching Patient ID and demographics returns `match_confirmed`.
7. 200 response with demographic differences returns `mismatch`; missing/ambiguous comparison fields returns `insufficient_data` or `manual_review`.
8. 404 returns `not_found`; 401/403/429/5xx and malformed/oversized bodies produce sanitized failure outcomes.
9. No Patient write, identity link persistence, or Production request occurs.
10. Audit event is tenant-scoped and contains hashes/metadata only, never raw identifiers or clinical payload.
11. Tenant A cannot read Tenant B's Patient even if it supplies Tenant B's Patient ID or IHS.
12. Verify the live deployed Lambda package checksum against the reviewed candidate before any deployment claim.

## Sources

- Current official SATUSEHAT Patient resource: https://satusehat.kemkes.go.id/platform/docs/id/fhir/resources/patient/
- Official SATUSEHAT onboarding/prerequisites (Patient IHS lookup via FHIR GET): https://satusehat.kemkes.go.id/platform/docs/id/fhir/prerequisites/
- Supplied project reference: *Dokumentasi Teknis SATUSEHAT - Master Patient Index (MPI) ReST API v2.1 Public.pdf*, 23 October 2023, section 2, Patient - Detail Data (GET /Patient/:id).

**Important:** this contract does not prove the candidate Lambda implements it, that a Sandbox request has succeeded, or that any deployment has occurred.
