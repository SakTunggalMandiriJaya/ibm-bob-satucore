# AWS SATUSEHAT Patient Create Bridge

**Status:** IMPLEMENTED IN BRANCH; NOT DEPLOYED.  
**Branch:** `fix/mpi-aws-egress`  
**Handler:** `patient_create.lambda_handler`  
**Runtime target:** Python 3.13  
**Route target:** `POST /patient-create` on the existing SATUCORE HTTP API.

## Responsibility

This Lambda is the only component that performs SATUSEHAT OAuth and FHIR Patient network calls for the Create Patient-by-NIK path. Supabase remains responsible for authentication, tenant/facility scope, source Patient ownership, exact-resource approval, payload hash, recent MPI no-match gate, idempotency claim, transaction state, audit and reconciliation.

The Lambda independently:
1. Requires API Gateway Lambda-authorizer context for an active tenant/user/role.
2. Verifies a short-lived HS256 assertion bound to tenant, user, role, local facility, SATUSEHAT Organization, local Patient, FHIR resource, approval, transaction, idempotency hash, payload hash, NIK hash and credential fingerprint.
3. Recomputes the canonical FHIR Patient payload hash and validates the official NIK identifier.
4. Resolves facility credentials from AWS Secrets Manager; never accepts credentials in the request.
5. Obtains Sandbox OAuth2.
6. **Repeats MPI GET by NIK immediately before Patient POST.** Any match blocks Patient creation; ambiguous, malformed, paginated or failed MPI responses also block creation.
7. Sends FHIR Patient POST only after a complete zero-match MPI response.
8. Returns only HTTP status, remote Patient ID and official IHS identifier; never echoes Patient demographics, NIK, access token or provider response body.
9. Returns an explicit reconciliation state for uncertain/partial success; no blind retry.

## Request contract

The request body contains exactly:
- `operation=patient_create`
- local `patient_id`
- `fhir_resource_id`
- `approval_id`
- `transaction_id`
- `idempotency_key`
- canonical `payload_hash`
- approved FHIR R4 `patient` resource

Headers:
- `Authorization: Bearer <Supabase user JWT>`
- `x-satucore-tenant-id`
- `x-satucore-local-organization-id`
- `x-satucore-organization-id`
- `x-satucore-bridge-assertion`

The JWT is independently validated by the dedicated API Gateway Lambda authorizer; the HMAC assertion is independently validated by the Patient bridge.

## Response contract

- `200 created`: remote Patient ID and exactly one official IHS identifier are present.
- `409 match_found/manual_review`: final MPI recheck found one or more records; no Patient POST was sent.
- `502 rejected`: OAuth/MPI precondition or explicit SATUSEHAT 4xx Patient rejection; no success is reported.
- `202 reconciliation_required`: remote outcome is uncertain, response malformed, or a Patient may have been created without a safely linkable identifier. Never retry automatically.

## Facility credential configuration

Use the same facility-to-secret mapping already verified by the AWS facility preflight:
- local Organization UUID `f4398d04-1ee2-40dc-b384-28e070244c7b` → `SATUCORE/SATUSEHAT/Sandbox/TenantA`
- local Organization UUID `6bd7eb99-ec2c-4b9c-aa10-55966355d506` → `SATUCORE/SATUSEHAT/Sandbox/TenantB`

Do not copy secret values into source, GitHub, Supabase data, logs or documentation.

## AWS deployment prerequisites (not executed)

An existing Lambda named `satucore-satusehat-sandbox-patient-bridge` was found during read-only inventory. It is currently not targeted by any API Gateway integration or route. It is preserved and must not be overwritten without a separate code/package review.

The new bridge should use a distinct Lambda name `satucore-satusehat-patient-create-bridge` and a least-privilege execution role. A pre-existing `SATUCORE-SATUSEHAT-PatientBridgeRole` exists and currently has read access to the two tenant Sandbox secrets and CloudWatch logging; it does not yet have access to a dedicated Patient-create assertion secret. Review and amend policy only during approved deployment.

Required configuration:
- Python 3.13; handler `patient_create.lambda_handler`; Lambda timeout 28 seconds; memory 256 MB.
- API Gateway HTTP API integration timeout: 30,000 ms maximum; configure the integration to 30,000 ms.
- Supabase Edge Function bridge fetch timeout: 29,000 ms, leaving margin before the API Gateway limit.
- Bridge internal synchronous budget: 26 seconds total, with phase ceilings of 5 seconds for OAuth, 7 seconds for final MPI, and 9 seconds for Patient POST. Each phase is capped by the remaining total budget.
- Secrets Manager SDK calls use a 1-second connect timeout, 2-second read timeout, and one attempt to avoid hidden SDK retries consuming the synchronous budget.
- `BRIDGE_ASSERTION_SECRET_ARN`: dedicated Patient-create HMAC secret (do not reuse the facility-preflight assertion secret).
- `ORGANIZATION_SECRET_MAP`: exact verified facility-to-Secrets-Manager mapping above.
- IAM: the PatientBridge role trust already permits Lambda. Extend its Secrets Manager GetSecretValue/DescribeSecret resource list to include only the dedicated Patient-create assertion secret ARN, and extend its CloudWatch log stream resource to `/aws/lambda/satucore-satusehat-patient-create-bridge:*`. The deploying principal must also be granted `iam:PassRole` on this exact role; current limited deployment policy only allows passing `SATUCORE-LambdaExecutionRole`.
- API Gateway: `POST /patient-create`, Lambda proxy payload 2.0. Reuse the existing `satucore-satusehat-mpi-authorizer` (REQUEST, payload 2.0, simple responses, zero-second result TTL, Authorization and X-SATUCORE-Tenant-Id identity sources) to avoid creating a duplicate authorizer. The bridge independently enforces its narrower submitter/admin role allowlist and verifies the HMAC assertion.
- API stage `$default` has `AutoDeploy=false`; an explicit deployment and stage update are required after route/integration setup.
- Supabase Edge secrets: `SATUSEHAT_AWS_PATIENT_CREATE_URL=https://vpwt4mhknc.execute-api.ap-southeast-3.amazonaws.com/patient-create` and `SATUSEHAT_BRIDGE_ASSERTION_SECRET` matching the dedicated AWS secret.
- Deploy the branch Edge Function only after the API route and Lambda have been verified.

No Lambda, IAM policy, API route, API deployment, secret, Supabase function, or database migration was changed by this branch implementation.
