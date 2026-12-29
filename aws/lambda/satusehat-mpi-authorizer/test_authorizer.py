import logging
import os
import unittest
from unittest import mock

import authorizer


TENANT_ID = "tenant-b-uuid"
USER_ID = "tenant-b-user-uuid"
TOKEN = "sensitive-test-token"
HEADERS = {
    "authorization": "Bearer " + TOKEN,
    "x-satucore-tenant-id": TENANT_ID,
}
USER = {"id": USER_ID}
MEMBERSHIP = {
    "tenant_id": TENANT_ID,
    "user_id": USER_ID,
    "role": "tenant_admin",
    "status": "active",
}
TENANT = {"id": TENANT_ID, "status": "active"}


class AuthorizerTests(unittest.TestCase):
    def setUp(self):
        self.env = mock.patch.dict(os.environ, {
            "SUPABASE_URL": "https://project.example.supabase.co",
            "SUPABASE_ANON_KEY": "test-publishable-key",
        })
        self.env.start()
        self.addCleanup(self.env.stop)

    def run_with_responses(self, *responses):
        with mock.patch.object(authorizer, "_get_json", side_effect=responses):
            return authorizer.lambda_handler({"headers": HEADERS}, None)

    def assert_denied_with_reason(self, reason, *responses):
        with self.assertLogs(authorizer.LOGGER, level="WARNING") as captured:
            result = self.run_with_responses(*responses)
        self.assertEqual(result, {"isAuthorized": False})
        self.assertTrue(any("reason=" + reason in line for line in captured.output))

    def test_active_tenant_admin_is_authorized(self):
        result = self.run_with_responses(
            (200, USER), (200, [MEMBERSHIP]), (200, [TENANT])
        )
        self.assertTrue(result["isAuthorized"])
        self.assertEqual(result["context"], {
            "user_id": USER_ID, "tenant_id": TENANT_ID, "role": "tenant_admin"
        })

    def test_missing_bearer_is_denied_without_supabase_call(self):
        with mock.patch.object(authorizer, "_get_json") as get_json:
            with self.assertLogs(authorizer.LOGGER, level="WARNING") as captured:
                result = authorizer.lambda_handler({"headers": {
                    "x-satucore-tenant-id": TENANT_ID
                }}, None)
        self.assertEqual(result, {"isAuthorized": False})
        get_json.assert_not_called()
        self.assertIn("reason=missing_or_invalid_auth_headers", captured.output[0])

    def test_supabase_auth_http_error_is_diagnosed(self):
        self.assert_denied_with_reason("supabase_auth_http_error", (401, None))

    def test_invalid_auth_user_payload_is_diagnosed(self):
        self.assert_denied_with_reason("supabase_auth_user_invalid", (200, {"id": ""}))

    def test_membership_http_error_is_diagnosed(self):
        self.assert_denied_with_reason("tenant_members_http_error", (200, USER), (403, None))

    def test_missing_membership_is_denied(self):
        self.assert_denied_with_reason("tenant_membership_not_unique", (200, USER), (200, []))

    def test_disallowed_role_is_denied(self):
        membership = {**MEMBERSHIP, "role": "submitter"}
        self.assert_denied_with_reason(
            "tenant_role_not_allowed", (200, USER), (200, [membership])
        )

    def test_membership_scope_mismatch_is_denied(self):
        membership = {**MEMBERSHIP, "tenant_id": "another-tenant"}
        self.assert_denied_with_reason(
            "tenant_membership_scope_or_status_mismatch",
            (200, USER), (200, [membership])
        )

    def test_tenant_http_error_is_diagnosed(self):
        self.assert_denied_with_reason(
            "tenant_status_http_error", (200, USER), (200, [MEMBERSHIP]), (500, None)
        )

    def test_inactive_or_missing_tenant_is_denied(self):
        self.assert_denied_with_reason(
            "active_tenant_not_found", (200, USER), (200, [MEMBERSHIP]), (200, [])
        )

    def test_unexpected_exception_logs_type_only_and_fails_closed(self):
        with mock.patch.object(authorizer, "_get_json", side_effect=RuntimeError(TOKEN)):
            with self.assertLogs(authorizer.LOGGER, level="ERROR") as captured:
                result = authorizer.lambda_handler({"headers": HEADERS}, None)
        self.assertEqual(result, {"isAuthorized": False})
        joined = "\n".join(captured.output)
        self.assertIn("error_type=RuntimeError", joined)
        self.assertNotIn(TOKEN, joined)


if __name__ == "__main__":
    unittest.main(verbosity=2)
