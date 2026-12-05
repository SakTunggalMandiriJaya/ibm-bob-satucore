import json
import os
import unittest
import sys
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


class AuthorizerTests(unittest.TestCase):
    def setUp(self):
        os.environ["SUPABASE_URL"] = "https://example.supabase.co"
        os.environ["SUPABASE_ANON_KEY"] = "public-test-key"

    @patch.object(authorizer, "_request_json")
    def test_authorizes_active_member_in_requested_tenant(self, request):
        request.side_effect = [
            (200, {"id": "user-1"}),
            (200, [{"tenant_id": "tenant-1", "user_id": "user-1", "role": "submitter", "status": "active"}]),
        ]
        result = authorizer.lambda_handler({"headers": {"authorization": "Bearer token", "x-satucore-tenant-id": "tenant-1"}}, None)
        self.assertTrue(result["isAuthorized"])
        self.assertEqual(result["context"]["tenant_id"], "tenant-1")

    @patch.object(authorizer, "_request_json")
    def test_denies_unauthorized_role(self, request):
        request.side_effect = [
            (200, {"id": "user-1"}),
            (200, [{"tenant_id": "tenant-1", "user_id": "user-1", "role": "auditor", "status": "active"}]),
        ]
        result = authorizer.lambda_handler({"headers": {"authorization": "Bearer token", "x-satucore-tenant-id": "tenant-1"}}, None)
        self.assertFalse(result["isAuthorized"])

    @patch.object(authorizer, "_request_json")
    def test_denies_inactive_membership(self, request):
        request.side_effect = [
            (200, {"id": "user-1"}),
            (200, [{"tenant_id": "tenant-1", "user_id": "user-1", "role": "submitter", "status": "inactive"}]),
        ]
        result = authorizer.lambda_handler({"headers": {"authorization": "Bearer token", "x-satucore-tenant-id": "tenant-1"}}, None)
        self.assertFalse(result["isAuthorized"])

    def test_denies_missing_token_or_tenant(self):
        self.assertFalse(authorizer.lambda_handler({"headers": {}}, None)["isAuthorized"])


class PatientBridgeTests(unittest.TestCase):
    def test_rejects_without_trusted_authorizer_context(self):
        result = patient_bridge.lambda_handler({"requestContext": {}, "body": "{}"}, None)
        self.assertEqual(result["statusCode"], 403)

    def test_rejects_non_patient_resource(self):
        event = {
            "requestContext": {"authorizer": {"lambda": {"tenant_id": "tenant-1", "user_id": "user-1", "role": "submitter"}}},
            "body": json.dumps({"patient": {"resourceType": "Observation"}}),
        }
        result = patient_bridge.lambda_handler(event, None)
        self.assertEqual(result["statusCode"], 400)

    def test_rejects_body_tenant_override(self):
        event = {
            "requestContext": {"authorizer": {"lambda": {"tenant_id": "tenant-1", "user_id": "user-1", "role": "submitter"}}},
            "body": json.dumps({"tenant_id": "tenant-2", "patient": {"resourceType": "Patient"}}),
        }
        result = patient_bridge.lambda_handler(event, None)
        self.assertEqual(result["statusCode"], 400)


if __name__ == "__main__":
    unittest.main()
