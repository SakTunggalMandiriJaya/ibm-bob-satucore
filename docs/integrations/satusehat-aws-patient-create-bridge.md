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

The JWT is independently validated by the existing API Gateway MPI Lambda authorizer; the HMAC assertion is independently validated by the Patient bridge.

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

The new bridge must use a distinct Lambda name `satucore-satusehat-patient-create-bridge`; do not overwrite `satucore-satusehat-sandbox-patient-bridge`. Reuse `SATUCORE-SATUSEHAT-PatientBridgeRole` only after the following narrowly scoped additions are approved. Its existing trust relationship already allows `lambda.amazonaws.com`; its current policies already allow tenant Sandbox secret reads, but its log resource covers only `/aws/lambda/satucore-satusehat-sandbox-*` and it cannot read the Patient Create assertion secret.

Add a separate inline role policy named `SATUCORE-PatientCreateBridgeLeastPrivilege` (the secret name below must be used when creating the secret):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ReadOnlyPatientCreateAssertionSecret",
      "Effect": "Allow",
      "Action": ["secretsmanager:GetSecretValue", "secretsmanager:DescribeSecret"],
      "Resource": "arn:aws:secretsmanager:ap-southeast-3:776217095312:secret:SATUCORE/SATUSEHAT/Bridge/PatientCreateAssertion-*"
    },
    {
      "Sid": "WritePatientCreateBridgeLogs",
      "Effect": "Allow",
      "Action": ["logs:CreateLogStream", "logs:PutLogEvents"],
      "Resource": "arn:aws:logs:ap-southeast-3:776217095312:log-group:/aws/lambda/satucore-satusehat-patient-create-bridge:*"
    }
  ]
}
```

The existing `SATUCORE-LambdaLogging` policy already permits `logs:CreateLogGroup`; do not broaden its wildcard. The existing tenant Sandbox secret policy is retained unchanged.

The deployment principal also needs this narrowly scoped addition to its deployment policy so Lambda can receive the exact execution role:

```json
{
  "Sid": "PassOnlySATUCOREPatientBridgeRoleToLambda",
  "Effect": "Allow",
  "Action": "iam:PassRole",
  "Resource": "arn:aws:iam::776217095312:role/SATUCORE-SATUSEHAT-PatientBridgeRole",
  "Condition": {"StringEquals": {"iam:PassedToService": "lambda.amazonaws.com"}}
}
```

The currently inspected deployment policy allows `iam:PassRole` only for `SATUCORE-LambdaExecutionRole`, and does not grant `iam:PutRolePolicy`; an IAM administrator must apply the role policy addition and PassRole grant. Do not grant wildcard PassRole, IAM role creation, or managed-policy attachment. Use the default Secrets Manager AWS-managed key unless a customer-managed key is explicitly required; if a CMK is used, separately review the exact KMS decrypt grant.

Required configuration:
- Python 3.13; handler `patient_create.lambda_handler`; Lambda timeout 28 seconds; memory 256 MB.
- API Gateway HTTP API integration timeout: 30,000 ms maximum; configure the integration to 30,000 ms.
- Supabase Edge Function bridge fetch timeout: 29,000 ms, leaving margin before the API Gateway limit.
- Bridge internal synchronous budget: 26 seconds total, with phase ceilings of 5 seconds for OAuth, 7 seconds for final MPI, and 9 seconds for Patient POST. Each phase is capped by the remaining total budget.
- SATUSEHAT Patient-create requests use `Content-Type: application/json` and `Accept: application/json` as specified by the current Patient API catalogue. Do not substitute `application/fhir+json` for this endpoint without a verified SATUSEHAT contract change.
- For the MPI v2.1 NIK-based new-Patient workflow, the documented minimum requires identifier, name, birthDate, gender (`male` or `female`), address and administrative address extension (province, city, district, village, RT and RW). The bridge validator must enforce this specific use case rather than accepting `other` or `unknown` for gender.
- The bridge and Edge Function validators also require the MPI v2.1 address components: `use=home`, non-empty `line`, `city`, `postalCode`, `country=ID`, the exact AdministrativeCode extension URL, and non-empty `valueCode` for all six administrative parts. These checks mirror the MPI v2.1 minimum-data table (23 October 2023, §B.1.1, pp. 15–16); confirm against any newer applicable SATUSEHAT implementation guide before Production use.
- SATUSEHAT's Patient-create response documentation guarantees a Patient `id`, but does not guarantee that the POST response includes the official IHS identifier. The bridge therefore uses the returned resource ID for a GET readback when the POST body omits IHS, and accepts the result only when the readback Patient ID, official NIK and official IHS identifier are consistent. A failed or incomplete readback is `reconciliation_required`; it is never retried automatically.
- Secrets Manager SDK calls use a 1-second connect timeout, 2-second read timeout, and one attempt to avoid hidden SDK retries consuming the synchronous budget.
- `BRIDGE_ASSERTION_SECRET_ARN`: dedicated Patient-create HMAC secret (do not reuse the facility-preflight assertion secret).
- `ORGANIZATION_SECRET_MAP`: exact verified facility-to-Secrets-Manager mapping above.
- IAM: the PatientBridge role trust already permits Lambda. Extend its Secrets Manager GetSecretValue/DescribeSecret resource list to include only the dedicated Patient-create assertion secret ARN, and extend its CloudWatch log stream resource to `/aws/lambda/satucore-satusehat-patient-create-bridge:*`. The deploying principal must also be granted `iam:PassRole` on this exact role; current limited deployment policy only allows passing `SATUCORE-LambdaExecutionRole`.
- API Gateway: `POST /patient-create`, Lambda proxy payload 2.0. Reuse the existing `satucore-satusehat-mpi-authorizer` (REQUEST, payload 2.0, simple responses, zero-second result TTL, Authorization and X-SATUCORE-Tenant-Id identity sources) to avoid creating a duplicate authorizer. The bridge independently enforces its narrower submitter/admin role allowlist and verifies the HMAC assertion.
- Lambda resource permission: add one invoke permission to the new Patient Create function for `apigateway.amazonaws.com`, scoped to `arn:aws:execute-api:ap-southeast-3:776217095312:vpwt4mhknc/*/POST/patient-create`. Do not broaden the existing MPI bridge permission or authorizer permission. The existing MPI authorizer already has an API Gateway invoke permission scoped to its authorizer ID; reusing it requires no new authorizer permission.
- API stage `$default` has `AutoDeploy=false`; an explicit deployment and stage update are required after route/integration setup.
- Supabase Edge secrets: `SATUSEHAT_AWS_PATIENT_CREATE_URL=https://vpwt4mhknc.execute-api.ap-southeast-3.amazonaws.com/patient-create` and `SATUSEHAT_PATIENT_CREATE_ASSERTION_SECRET` matching the dedicated AWS secret. Keep the existing `SATUSEHAT_BRIDGE_ASSERTION_SECRET` reserved for Facility Preflight.
- Deploy the branch Edge Function only after the API route and Lambda have been verified.

No Lambda, IAM policy, API route, API deployment, secret, Supabase function, or database migration was changed by this branch implementation.
