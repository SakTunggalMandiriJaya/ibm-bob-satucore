# AWS Patient GET route — deployment gate

Status: implementation specification only. This file does not create or deploy an AWS route.

## Verified current API

- API: `satucore-satusehat-sandbox-api`
- API ID: `vpwt4mhknc`
- Region: `ap-southeast-3`
- Endpoint: `https://vpwt4mhknc.execute-api.ap-southeast-3.amazonaws.com`
- Stage: `$default`, `AutoDeploy=false`
- Existing authorizer: `xn7866` (`satucore-satusehat-mpi-authorizer`)
- Existing live bridge: `satucore-satusehat-mpi-bridge`
- Existing route `POST /mpi-lookup` uses the authorizer and live bridge.
- No `POST /patient-get` route existed at inspection time.

## Required route

Create a new HTTP API route:

- Route key: `POST /patient-get`
- Authorization type: `CUSTOM`
- Authorizer ID: `xn7866`
- Integration: AWS_PROXY to the existing live bridge Lambda:
  `arn:aws:lambda:ap-southeast-3:776217095312:function:satucore-satusehat-mpi-bridge`

The reviewed bridge handler supports `operation=patient_get` with the signed assertion purpose `patient_get` and an `ihs_hash` claim. The route must not target the isolated test Lambda, which contains synthetic placeholder facility credentials.

## Deployment prerequisites

Before applying this route, verify again that the live Lambda package still contains the Patient GET operation and that the authorizer passes the expected `tenant_id`, `user_id`, and `role` in `requestContext.authorizer.lambda`.

Check the live Lambda resource policy. Add a narrowly scoped API Gateway invoke permission only if no equivalent permission already exists. Do not broaden an existing permission.

After route creation, create a new deployment for the non-auto-deploy `$default` stage. Preserve the current deployment ID for rollback.

## Request contract

Headers:
- `Authorization: Bearer <Supabase user access token>`
- `X-Satucore-Tenant-Id`
- `X-Satucore-Local-Organization-Id`
- `X-Satucore-Organization-Id`
- `X-Satucore-Bridge-Assertion`

JSON body:
```json
{
  "operation": "patient_get",
  "patient_id": "<local SATUCORE patient UUID>",
  "ihs_number": "<existing IHS number>"
}
```

The bridge must validate the JWT assertion, tenant/user/role/facility context, credential fingerprint, IHS hash, and one-time JTI before OAuth or FHIR calls.

## No direct SATUSEHAT calls

Supabase Edge Functions must call only the pinned AWS API Gateway hostname. They must not request SATUSEHAT OAuth tokens or call SATUSEHAT FHIR endpoints directly.

## Deployment is not authorized by this document

No API Gateway route, Lambda permission, stage deployment, Supabase secret, or Edge Function deployment is performed by adding this file. Those are separate release actions requiring review and explicit authorization.
