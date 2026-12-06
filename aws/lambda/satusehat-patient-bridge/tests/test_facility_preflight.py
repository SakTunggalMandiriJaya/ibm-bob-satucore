import base64
import hashlib
import hmac
import json
import os
import sys
import time
import urllib.request
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
try:
    import boto3  # noqa: F401
except ImportError:
    import types
    sys.modules["boto3"] = types.SimpleNamespace(client=lambda *args, **kwargs: None)

import facility_preflight


SECRET = "unit-test-bridge-assertion-secret-32-bytes-minimum"
TENANT = "tenant-1"
USER = "user-1"
LOCAL_ORG = "local-org-1"
SATU_ORG = "satusehat-org-1"


def _b64(value):
    return base64.urlsafe_b64encode(value if isinstance(value, bytes) else value.encode()).decode().rstrip("=")


def _assertion(**overrides):
    now = int(time.time())
    claims = {
        "iss": "satucore-facility-preflight",
        "aud": "satucore-facility-preflight-bridge",
        "purpose": "facility_preflight",
        "sub": USER,
        "tenant_id": TENANT,
        "role": "clinic_admin",
        "organization_id": LOCAL_ORG,
        "satusehat_organization_id": SATU_ORG,
        "credential_fingerprint": hashlib.sha256(b"client-id:client-secret").hexdigest(),
        "iat": now,
        "exp": now + 60,
    }
    claims.update(overrides)
    head = _b64(json.dumps({"alg": "HS256", "typ": "JWT"}, separators=(",", ":")))
    body = _b64(json.dumps(claims, separators=(",", ":")))
    signing = head + "." + body
    sig = hmac.new(SECRET.encode(), signing.encode("ascii"), hashlib.sha256).digest()
    return signing + "." + _b64(sig)


def _event(assertion=None, context=None):
    return {
        "headers": {
            "x-satucore-local-organization-id": LOCAL_ORG,
            "x-satucore-organization-id": SATU_ORG,
            "x-satucore-bridge-assertion": assertion or _assertion(),
        },
        "requestContext": {"authorizer": {"lambda": context if context is not None else {
            "tenant_id": TENANT, "user_id": USER, "role": "clinic_admin"
        }}},
        "body": json.dumps({"operation": "facility_preflight"}),
    }


class Response:
    def __init__(self, status, body):
        self.status = status
        self.headers = {"Content-Type": "application/fhir+json"}
        self.body = json.dumps(body).encode()

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False

    def read(self, _limit):
        return self.body


class FacilityPreflightTests(unittest.TestCase):
    @patch.object(facility_preflight.patient_bridge, "_read_assertion_secret", return_value=SECRET)
    def test_rejects_assertion_for_different_facility(self, _secret):
        result = facility_preflight.lambda_handler(_event(assertion=_assertion(organization_id="other-org")), None)
        self.assertEqual(result["statusCode"], 403)

    @patch.object(facility_preflight.patient_bridge, "_read_assertion_secret", return_value=SECRET)
    def test_rejects_untrusted_authorizer_context(self, _secret):
        result = facility_preflight.lambda_handler(_event(context={}), None)
        self.assertEqual(result["statusCode"], 403)

    @patch("urllib.request.urlopen")
    @patch.object(facility_preflight.patient_bridge, "_post")
    @patch.object(facility_preflight.patient_bridge, "_read_secret", return_value=("client-id", "client-secret"))
    @patch.object(facility_preflight.patient_bridge, "_read_assertion_secret", return_value=SECRET)
    def test_verifies_oauth_fhir_r4_and_exact_organization(self, _assertion, _credentials, post, urlopen):
        post.return_value = (200, {"access_token": "synthetic-token", "token_type": "BearerToken", "expires_in": "3599"})
        urlopen.side_effect = [
            Response(200, {"resourceType": "CapabilityStatement", "fhirVersion": "4.0.1"}),
            Response(200, {"resourceType": "Organization", "id": SATU_ORG}),
        ]
        result = facility_preflight.lambda_handler(_event(), None)
        body = json.loads(result["body"])
        self.assertEqual(result["statusCode"], 200)
        self.assertTrue(body["organization_verified"])
        self.assertEqual(body["fhir_version"], "4.0.1")
        self.assertFalse(body["patient_submission_enabled"])
        self.assertEqual(urlopen.call_count, 2)

    @patch.object(facility_preflight.urllib.request, "urlopen")
    @patch.object(facility_preflight.patient_bridge, "_post")
    @patch.object(facility_preflight.patient_bridge, "_read_secret", return_value=("client-id", "client-secret"))
    @patch.object(facility_preflight.patient_bridge, "_read_assertion_secret", return_value=SECRET)
    def test_rejects_organization_id_mismatch(self, _assertion, _credentials, post, urlopen):
        post.return_value = (200, {"access_token": "synthetic-token", "token_type": "BearerToken", "expires_in": "3599"})
        urlopen.side_effect = [
            Response(200, {"resourceType": "CapabilityStatement", "fhirVersion": "4.0.1"}),
            Response(200, {"resourceType": "Organization", "id": "different-org"}),
        ]
        result = facility_preflight.lambda_handler(_event(), None)
        self.assertEqual(result["statusCode"], 409)
        body = json.loads(result["body"])
        self.assertEqual(body["stage"], "organization")

    @patch.object(facility_preflight.patient_bridge, "_read_assertion_secret", return_value=SECRET)
    def test_rejects_wrong_assertion_purpose(self, _secret):
        result = facility_preflight.lambda_handler(_event(assertion=_assertion(purpose="patient_submit")), None)
        self.assertEqual(result["statusCode"], 400)
        body = json.loads(result["body"])
        self.assertEqual(body["stage"], "assertion_verification")
        self.assertEqual(body["diagnostic_code"], "preflight_input_or_configuration_invalid")


if __name__ == "__main__":
    unittest.main()
