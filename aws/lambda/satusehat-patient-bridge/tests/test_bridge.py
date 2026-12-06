import base64
import hashlib
import hmac
import json
import os
import sys
import time
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT.parent / "satusehat-authorizer"))
try:
    import boto3  # noqa: F401
except ImportError:
    import types
    sys.modules["boto3"] = types.SimpleNamespace(client=lambda *args, **kwargs: None)

import authorizer
import patient_bridge


SECRET = "unit-test-bridge-assertion-secret-32-bytes-minimum"
TENANT = "tenant-1"
USER = "user-1"
ORG = "satusehat-org-1"
PATIENT = {"resourceType": "Patient", "name": [{"text": "Synthetic Patient"}]}


def _b64url(value):
    if isinstance(value, str):
        value = value.encode("utf-8")
    return base64.urlsafe_b64encode(value).decode("ascii").rstrip("=")


def _signed_assertion(patient=None, **overrides):
    now = int(time.time())
    body = patient if patient is not None else PATIENT
    canonical = patient_bridge._canonical_json(body).encode("utf-8")
    claims = {
        "iss": "satucore-patient-submit",
        "aud": "satucore-patient-bridge",
        "sub": USER,
        "tenant_id": TENANT,
        "role": "submitter",
        "organization_id": "local-org-1",
        "satusehat_organization_id": ORG,
        "fhir_resource_id": "resource-1",
        "approval_id": "approval-1",
        "payload_hash": hashlib.sha256(canonical).hexdigest(),
        "credential_fingerprint": hashlib.sha256(b"client-id:client-secret").hexdigest(),
        "idempotency_key": "idempotency-key-123456",
        "iat": now,
        "exp": now + 60,
    }
    claims.update(overrides)
    header = _b64url(json.dumps({"alg": "HS256", "typ": "JWT"}, separators=(",", ":")))
    payload = _b64url(json.dumps(claims, separators=(",", ":")))
    signing_input = header + "." + payload
    signature = hmac.new(SECRET.encode("utf-8"), signing_input.encode("ascii"), hashlib.sha256).digest()
    return signing_input + "." + _b64url(signature)


def _event(patient=None, assertion=None, context=None, body=None):
    if body is None:
        body = json.dumps({"patient": patient if patient is not None else PATIENT})
    return {
        "headers": {
            "x-satucore-organization-id": ORG,
            "x-satucore-bridge-assertion": assertion or _signed_assertion(patient),
        },
        "requestContext": {
            "authorizer": {
                "lambda": context or {
                    "tenant_id": TENANT,
                    "user_id": USER,
                    "role": "submitter",
                }
            }
        },
        "body": body,
        "isBase64Encoded": False,
    }


class AuthorizerTests(unittest.TestCase):
    def setUp(self):
        os.environ["SUPABASE_URL"] = "https://example.supabase.co"
        os.environ["SUPABASE_ANON_KEY"] = "public-test-key"

    @patch.object(authorizer, "_request_json")
    def test_authorizes_active_member_in_active_tenant(self, request):
        request.side_effect = [
            (200, {"id": USER}),
            (200, [{"tenant_id": TENANT, "user_id": USER, "role": "submitter", "status": "active"}]),
            (200, [{"id": TENANT, "status": "active"}]),
        ]
        result = authorizer.lambda_handler({
            "headers": {
                "authorization": "Bearer token",
                "x-satucore-tenant-id": TENANT,
            }
        }, None)
        self.assertTrue(result["isAuthorized"])
        self.assertEqual(result["context"]["tenant_id"], TENANT)

    @patch.object(authorizer, "_request_json")
    def test_denies_unauthorized_role(self, request):
        request.side_effect = [
            (200, {"id": USER}),
            (200, [{"tenant_id": TENANT, "user_id": USER, "role": "auditor", "status": "active"}]),
            (200, [{"id": TENANT, "status": "active"}]),
        ]
        result = authorizer.lambda_handler({
            "headers": {
                "authorization": "Bearer token",
                "x-satucore-tenant-id": TENANT,
            }
        }, None)
        self.assertFalse(result["isAuthorized"])

    @patch.object(authorizer, "_request_json")
    def test_denies_inactive_tenant(self, request):
        request.side_effect = [
            (200, {"id": USER}),
            (200, [{"tenant_id": TENANT, "user_id": USER, "role": "submitter", "status": "active"}]),
            (200, [{"id": TENANT, "status": "suspended"}]),
        ]
        result = authorizer.lambda_handler({
            "headers": {
                "authorization": "Bearer token",
                "x-satucore-tenant-id": TENANT,
            }
        }, None)
        self.assertFalse(result["isAuthorized"])

    def test_denies_missing_token_or_tenant(self):
        self.assertFalse(authorizer.lambda_handler({"headers": {}}, None)["isAuthorized"])


class PatientBridgeTests(unittest.TestCase):
    def test_rejects_without_trusted_authorizer_context(self):
        result = patient_bridge.lambda_handler({"requestContext": {}, "body": "{}"}, None)
        self.assertEqual(result["statusCode"], 403)

    def test_rejects_missing_signed_assertion(self):
        event = _event()
        event["headers"].pop("x-satucore-bridge-assertion")
        result = patient_bridge.lambda_handler(event, None)
        self.assertEqual(result["statusCode"], 403)

    @patch.object(patient_bridge, "_read_assertion_secret", return_value=SECRET)
    def test_rejects_non_patient_resource(self, _secret):
        observation = {"resourceType": "Observation"}
        result = patient_bridge.lambda_handler(_event(patient=observation), None)
        self.assertEqual(result["statusCode"], 400)

    def test_rejects_body_tenant_override(self):
        result = patient_bridge.lambda_handler(
            _event(body=json.dumps({"tenant_id": "tenant-2", "patient": PATIENT})),
            None,
        )
        self.assertEqual(result["statusCode"], 400)

    @patch.object(patient_bridge, "_read_assertion_secret", return_value=SECRET)
    def test_rejects_tampered_patient_payload(self, _secret):
        altered = {"resourceType": "Patient", "name": [{"text": "Changed Patient"}]}
        result = patient_bridge.lambda_handler(
            _event(patient=altered, assertion=_signed_assertion(PATIENT)),
            None,
        )
        self.assertEqual(result["statusCode"], 409)

    @patch.object(patient_bridge, "_read_assertion_secret", return_value=SECRET)
    def test_rejects_assertion_for_different_tenant_context(self, _secret):
        result = patient_bridge.lambda_handler(
            _event(context={"tenant_id": "tenant-2", "user_id": USER, "role": "submitter"}),
            None,
        )
        self.assertEqual(result["statusCode"], 403)

    def test_rejects_expired_assertion(self):
        now = int(time.time())
        token = _signed_assertion(iat=now - 180, exp=now - 60)
        with self.assertRaises(ValueError):
            patient_bridge._verify_assertion(token, SECRET)

    def test_rejects_assertion_with_invalid_signature(self):
        token = _signed_assertion()
        token = token[:-1] + ("A" if token[-1] != "A" else "B")
        with self.assertRaises(ValueError):
            patient_bridge._verify_assertion(token, SECRET)


    @patch.object(patient_bridge, "_post")
    @patch.object(patient_bridge, "_read_secret", return_value=("client-id", "client-secret"))
    @patch.object(patient_bridge, "_read_assertion_secret", return_value=SECRET)
    def test_2xx_without_patient_id_is_outcome_unknown(self, _assertion_secret, _read_secret, post):
        post.side_effect = [
            (200, {"access_token": "synthetic-access-token"}),
            (201, {"resourceType": "Patient"}),
        ]
        result = patient_bridge.lambda_handler(_event(), None)
        body = json.loads(result["body"])
        self.assertEqual(result["statusCode"], 502)
        self.assertEqual(body["stage"], "outcome_unknown")
        self.assertTrue(body["outcome_unknown"])
        patient_request_headers = post.call_args_list[1].args[2]
        self.assertEqual(patient_request_headers["content-type"], "application/json")
        self.assertEqual(patient_request_headers["accept"], "application/json")

    @patch.object(patient_bridge, "_post")
    @patch.object(patient_bridge, "_read_secret", return_value=("client-id", "client-secret"))
    @patch.object(patient_bridge, "_read_assertion_secret", return_value=SECRET)
    def test_fhir_5xx_is_outcome_unknown(self, _assertion_secret, _read_secret, post):
        post.side_effect = [
            (200, {"access_token": "synthetic-access-token"}),
            (500, {"resourceType": "OperationOutcome", "issue": []}),
        ]
        result = patient_bridge.lambda_handler(_event(), None)
        body = json.loads(result["body"])
        self.assertEqual(result["statusCode"], 502)
        self.assertEqual(body["stage"], "outcome_unknown")
        self.assertTrue(body["outcome_unknown"])

    @patch.object(patient_bridge, "_post")
    @patch.object(patient_bridge, "_read_secret", return_value=("different-client", "different-secret"))
    @patch.object(patient_bridge, "_read_assertion_secret", return_value=SECRET)
    def test_rejects_credentials_that_do_not_match_verified_connection(self, _assertion_secret, _read_secret, post):
        result = patient_bridge.lambda_handler(_event(), None)
        body = json.loads(result["body"])
        self.assertEqual(result["statusCode"], 403)
        self.assertIn("do not match", body["error"])
        post.assert_not_called()

    @patch.dict(os.environ, {"ORGANIZATION_SECRET_MAP": json.dumps({"local-org-1": "secret-arn-org-1"})})
    @patch.object(patient_bridge, "secrets")
    def test_credentials_are_selected_by_local_organization(self, secrets_client):
        secrets_client.get_secret_value.return_value = {
            "SecretString": json.dumps({"client_id": "synthetic-client", "client_secret": "synthetic-secret"})
        }
        credentials = patient_bridge._read_secret("local-org-1")
        self.assertEqual(credentials, ("synthetic-client", "synthetic-secret"))
        secrets_client.get_secret_value.assert_called_once_with(SecretId="secret-arn-org-1")


if __name__ == "__main__":
    unittest.main()
