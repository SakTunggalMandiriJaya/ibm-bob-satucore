# SATUSEHAT AWS facility preflight

This function performs a read-only Sandbox preflight for one explicitly selected local Organization. It authenticates the user, checks active tenant membership and tenant status, resolves exactly one Sandbox connection for the selected facility, signs a 60-second assertion bound to the facility and credential fingerprint, and invokes the dedicated AWS `/facility-preflight` route.

The AWS handler obtains the facility-specific secret, verifies its fingerprint, requests Sandbox OAuth, reads `/metadata`, and reads `/Organization/{id}`. It returns only minimized verification fields. It never accepts a Patient resource and never performs a Patient write.

Required Edge Function secrets:
- `SATUSEHAT_BRIDGE_ASSERTION_SECRET`
- `SATUSEHAT_AWS_FACILITY_PREFLIGHT_URL` (the exact API Gateway `/facility-preflight` URL)
- Existing connection-specific credential reference secrets from `satusehat_connections`

The API Gateway route must use the existing tenant-aware Lambda REQUEST authorizer (payload 2.0, simple responses, TTL 0) and invoke the `facility_preflight.lambda_handler` Lambda. Do not enable Patient submission as part of this preflight deployment.
