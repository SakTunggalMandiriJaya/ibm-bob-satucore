import base64
import hashlib
import hmac
import importlib.util
import io
import json
import pathlib
import sys
import types
import unittest
from unittest import mock

# The Lambda runtime supplies boto3; stub Secrets Manager for unit tests.
fake_boto3 = types.ModuleType("boto3")
class FakeAwsClient:
    def put_item(self, **_kwargs):
        return {}
    def get_secret_value(self, **_kwargs):
        return {"SecretString": "test-secret"}
fake_boto3.client = lambda *_args, **_kwargs: FakeAwsClient()
sys.modules.setdefault("boto3", fake_boto3)

MODULE_PATH = pathlib.Path(__file__).with_name("mpi_lookup.py")
spec = importlib.util.spec_from_file_location("mpi_lookup", MODULE_PATH)
mpi = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mpi)


def b64url(value):
    return base64.urlsafe_b64encode(value).decode("ascii").rstrip("=")


def signed_assertion(secret, claims):
    header = b64url(json.dumps({"alg": "HS256", "typ": "JWT"}).encode())
    payload = b64url(json.dumps(claims).encode())
    message = (header + "." + payload).encode("ascii")
    signature = hmac.new(secret.encode(), message, hashlib.sha256).digest()
    return header + "." + payload + "." + b64url(signature)


def valid_claims(now=1_800_000_000):
    return {
        "iss": "satucore-mpi-lookup",
        "aud": "satucore-mpi-lookup-bridge",
        "purpose": "mpi_lookup",
        "sub": "user-1",
        "tenant_id": "tenant-1",
        "role": "clinician",
        "organization_id": "org-1",
        "satusehat_organization_id": "sat-org-1",
        "patient_id": "patient-1",
        "nik_hash": hashlib.sha256(b"1234567890123456").hexdigest(),
        "credential_fingerprint": hashlib.sha256(b"client:secret").hexdigest(),
        "jti": "123e4567-e89b-42d3-a456-426614174000",
        "iat": now,
        "exp": now + 60,
    }


class AssertionTests(unittest.TestCase):
    def setUp(self):
        self.secret = "test-bridge-secret-at-least-32-bytes"
        self.now = 1_800_000_000

    def verify(self, claims):
        token = signed_assertion(self.secret, claims)
        with mock.patch.object(mpi.time, "time", return_value=self.now + 1):
            return mpi._verify_assertion(token, self.secret)

    def test_valid_assertion(self):
        self.assertEqual(self.verify(valid_claims(self.now))["tenant_id"], "tenant-1")

    def test_invalid_signature_rejected(self):
        token = signed_assertion(self.secret, valid_claims(self.now))
        parts = token.split(".")
        signature = parts[2]
        parts[2] = ("A" if signature[0] != "A" else "B") + signature[1:]
        token = ".".join(parts)
        with mock.patch.object(mpi.time, "time", return_value=self.now + 1):
            with self.assertRaises(ValueError):
                mpi._verify_assertion(token, self.secret)

    def test_expired_assertion_rejected(self):
        token = signed_assertion(self.secret, valid_claims(self.now))
        with mock.patch.object(mpi.time, "time", return_value=self.now + 61):
            with self.assertRaises(ValueError):
                mpi._verify_assertion(token, self.secret)

    def test_wrong_role_rejected(self):
        claims = valid_claims(self.now)
        claims["role"] = "submitter"
        with self.assertRaises(ValueError):
            self.verify(claims)

    def test_wrong_audience_rejected(self):
        claims = valid_claims(self.now)
        claims["aud"] = "another-service"
        with self.assertRaises(ValueError):
            self.verify(claims)

    def test_assertion_lifetime_over_limit_rejected(self):
        claims = valid_claims(self.now)
        claims["exp"] = self.now + mpi.MAX_ASSERTION_TTL + 1
        with self.assertRaises(ValueError):
            self.verify(claims)

    def test_non_object_claims_rejected(self):
        token = signed_assertion(self.secret, ["not", "an", "object"])
        with mock.patch.object(mpi.time, "time", return_value=self.now + 1):
            with self.assertRaises(ValueError):
                mpi._verify_assertion(token, self.secret)

    def test_non_canonical_base64url_rejected(self):
        with self.assertRaises(ValueError):
            mpi._b64url_decode("ab=c")

    def test_missing_jti_rejected(self):
        claims = valid_claims(self.now)
        del claims["jti"]
        with self.assertRaises(ValueError):
            self.verify(claims)

    def test_invalid_jti_rejected(self):
        claims = valid_claims(self.now)
        claims["jti"] = "not-a-uuid"
        with self.assertRaises(ValueError):
            self.verify(claims)


class ReplayTests(unittest.TestCase):
    @mock.patch.dict(mpi.os.environ, {"MPI_REPLAY_TABLE": "satucore-mpi-bridge-replay"})
    @mock.patch.object(mpi.DYNAMODB, "put_item")
    def test_replay_item_uses_atomic_conditional_put_and_expiry(self, put_item):
        mpi._consume_assertion_once("123e4567-e89b-42d3-a456-426614174000", 1800000060)
        put_item.assert_called_once()
        args = put_item.call_args.kwargs
        self.assertEqual(args["ConditionExpression"], "attribute_not_exists(#jti)")
        self.assertEqual(args["Item"]["expires_at"]["N"], "1800000060")

    @mock.patch.dict(mpi.os.environ, {}, clear=True)
    def test_missing_replay_table_fails_closed(self):
        with self.assertRaises(RuntimeError):
            mpi._consume_assertion_once("123e4567-e89b-42d3-a456-426614174000", 1800000060)


class BundleTests(unittest.TestCase):
    def read(self, body):
        return mpi._read_bundle(io.BytesIO(json.dumps(body).encode()))

    def test_zero_matches(self):
        self.assertEqual(self.read({"resourceType": "Bundle", "total": 0, "entry": []}), (0, []))

    def test_one_official_ihs(self):
        body = {"resourceType": "Bundle", "total": 1, "entry": [{
            "resource": {"resourceType": "Patient", "identifier": [{
                "system": "https://fhir.kemkes.go.id/id/ihs-number",
                "use": "official", "value": "P123"
            }]}
        }]}
        self.assertEqual(self.read(body), (1, ["P123"]))

    def test_duplicate_ihs_values_are_deduplicated(self):
        identifier = {"system": "https://fhir.kemkes.go.id/id/ihs-number", "use": "official", "value": "P123"}
        body = {"resourceType": "Bundle", "total": 2, "entry": [
            {"resource": {"resourceType": "Patient", "identifier": [identifier]}},
            {"resource": {"resourceType": "Patient", "identifier": [identifier]}}
        ]}
        self.assertEqual(self.read(body), (2, ["P123"]))

    def test_multiple_distinct_ihs_values(self):
        body = {"resourceType": "Bundle", "total": 2, "entry": [
            {"resource": {"resourceType": "Patient", "identifier": [{
                "system": "https://fhir.kemkes.go.id/id/ihs-number", "use": "official", "value": "P1"
            }]}},
            {"resource": {"resourceType": "Patient", "identifier": [{
                "system": "https://fhir.kemkes.go.id/id/ihs-number", "use": "official", "value": "P2"
            }]}}
        ]}
        self.assertEqual(self.read(body), (2, ["P1", "P2"]))

    def test_non_patient_entry_rejected(self):
        body = {"resourceType": "Bundle", "total": 1, "entry": [
            {"resource": {"resourceType": "Observation", "identifier": []}}
        ]}
        with self.assertRaises(ValueError):
            self.read(body)

    def test_next_page_link_rejected(self):
        body = {"resourceType": "Bundle", "total": 1, "entry": [], "link": [
            {"relation": "next", "url": "https://example.invalid"}
        ]}
        with self.assertRaises(ValueError):
            self.read(body)

    def test_incomplete_bundle_total_rejected(self):
        body = {"resourceType": "Bundle", "total": 2, "entry": [
            {"resource": {"resourceType": "Patient", "identifier": []}}
        ]}
        with self.assertRaises(ValueError):
            self.read(body)

    def test_malformed_bundle_rejected(self):
        with self.assertRaises(ValueError):
            self.read({"resourceType": "Patient", "entry": []})

    def test_bundle_total_below_entry_count_rejected(self):
        body = {"resourceType": "Bundle", "total": 0, "entry": [
            {"resource": {"resourceType": "Patient", "identifier": []}}
        ]}
        with self.assertRaises(ValueError):
            self.read(body)


class HandlerTests(unittest.TestCase):
    def test_missing_authorizer_context_fails_closed(self):
        response = mpi.lambda_handler({"headers": {}, "body": "{}"}, None)
        self.assertEqual(response["statusCode"], 403)
        self.assertNotIn("patient_bridge", mpi.__dict__)

    def test_too_many_bundle_entries_rejected(self):
        body = {"resourceType": "Bundle", "entry": [
            {"resource": {"resourceType": "Patient", "identifier": []}}
            for _ in range(mpi.MAX_MPI_ENTRIES + 1)
        ]}
        with self.assertRaises(ValueError):
            mpi._read_bundle(io.BytesIO(json.dumps(body).encode()))

    def test_invalid_official_ihs_rejected(self):
        body = {"resourceType": "Bundle", "entry": [{
            "resource": {"resourceType": "Patient", "identifier": [{
                "system": "https://fhir.kemkes.go.id/id/ihs-number", "use": "official", "value": "BAD-IHS!"
            }]}
        }]}
        with self.assertRaises(ValueError):
            mpi._read_bundle(io.BytesIO(json.dumps(body).encode()))

    def test_oversized_bundle_rejected(self):
        response = io.BytesIO(b" " * (mpi.MAX_FHIR_RESPONSE_BYTES + 1))
        with self.assertRaises(ValueError):
            mpi._read_bundle(response)


if __name__ == "__main__":
    unittest.main(verbosity=2)
