# Dedicated AWS Patient GET bridge — deployment plan

## Purpose
Add a separate Lambda for SATUSEHAT Sandbox `GET /fhir-r4/v1/Patient/{IHS}`. Do not change the deployed MPI lookup, facility-preflight, or Patient submission Lambdas.

## Contract
- API Gateway route: `POST /patient-get` (new route; not yet created).
- Lambda operation: `patient_get`.
- Request JSON: exactly `operation`, `patient_id`, `ihs_number`.
- Headers: `Authorization` (Supabase JWT), `X-Satucore-Tenant-Id`, `X-Satucore-Local-Organization-Id`, `X-Satucore-Organization-Id`, `X-Satucore-Bridge-Assertion`.
- Assertion: HS256, 60-second maximum lifetime, issuer `satucore-patient-get`, audience `satucore-patient-get-bridge`, purpose `patient_get`; tenant/user/role/local facility/SATUSEHAT Organization/Patient ID, SHA-256 IHS hash, credential fingerprint, unique JTI, iat/exp.
- Authorizer context must supply tenant_id, user_id, role exactly as on the existing MPI route. Reuse only after inspecting the live authorizer contract; do not assume authorizer ID.
- Replay table: dedicated `PATIENT_GET_REPLAY_TABLE`, TTL attribute `expires_at`; do not reuse the MPI table without an explicit design review.
- Secrets: existing facility-specific secret mapping and a dedicated bridge assertion secret ARN. No secret values in code or logs.
- Response: minimized Patient fields only (resourceType, id, name, birthDate, gender); never return identifiers, addresses, telecom, contacts, or extensions. Not found is a distinct outcome.
- No Patient create/update, IHS linking, or demographic writes.

## Deployment gates
1. Review source and tests.
2. Provision a dedicated Lambda execution role with Secrets Manager read limited to Tenant A/Tenant B Sandbox secrets and the dedicated assertion secret; DynamoDB PutItem limited to its own replay table; CloudWatch log write only to its log group.
3. Create dedicated encrypted replay table with TTL and PITR.
4. Create API Gateway POST /patient-get AWS_PROXY integration to this Lambda and a verified JWT/tenant authorizer. Add narrow Lambda invoke permission.
5. Deploy a stage deployment with rollback retained.
6. Set Supabase function secrets and deploy the Edge adapter with JWT verification enabled.
7. Run synthetic Sandbox integration tests; no production credentials/data.
8. Connect UI only after backend passes.

## Not done
No AWS resources, routes, IAM, stage deployments, Supabase secrets/functions, database schema, or Patient records have been changed by this implementation commit.
