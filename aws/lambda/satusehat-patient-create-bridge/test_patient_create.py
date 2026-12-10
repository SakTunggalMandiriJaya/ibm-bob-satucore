import base64
import hashlib
import hmac
import importlib.util
import json
import pathlib
import sys
import types
import unittest
from unittest import mock

fake_boto3 = types.ModuleType("boto3")
fake_boto3.client = lambda *_args, **_kwargs: object()
sys.modules.setdefault("boto3", fake_boto3)

MODULE_PATH = pathlib.Path(__file__).with_name("patient_create.py")
spec = importlib.util.spec_from_file_location("patient_create", MODULE_PATH)
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)


def b64(value):
    return base64.urlsafe_b64encode(value).decode().rstrip("=")


def signed(secret, claims):
    head = b64(json.dumps({"alg": "HS256", "typ": "JWT"}).encode())
    body = b64(json.dumps(claims).encode())
    message = (head + "." + body).encode()
    sig = hmac.new(secret.encode(), message, hashlib.sha256).digest()
    return head + "." + body + "." + b64(sig)


def patient_payload():
    return {
        "resourceType": "Patient",
        "identifier": [{"system": bridge.NIK_SYSTEM, "use": "official", "value": "1234567890123456"}],
        "name": [{"use": "official", "text": "SYNTHETIC TEST PATIENT"}],
        "birthDate": "1990-01-02",
        "gender": "female",
        "address": [{
            "use": "home", "line": ["Jalan Contoh"], "city": "KOTA CONTOH",
            "postalCode": "12345", "country": "ID",
            "extension": [{
                "url": "https://fhir.kemkes.go.id/r4/StructureDefinition/administrativeCode",
                "extension": [
                    {"url": "province", "valueCode": "31"},
                    {"url": "city", "valueCode": "71"},
                    {"url": "district", "valueCode": "01"},
                    {"url": "village", "valueCode": "1001"},
                    {"url": "rt", "valueCode": "001"},
                    {"url": "rw", "valueCode": "002"}
                ]
            }]
        }]
    }


class PatientValidationTests(unittest.TestCase):
    def test_valid_synthetic_patient(self):
        self.assertEqual(bridge._validate_patient(patient_payload()), "1234567890123456")

    def test_missing_official_nik_rejected(self):
        patient = patient_payload()
        patient["identifier"] = []
        with self.assertRaises(ValueError):
            bridge._validate_patient(patient)

    def test_duplicate_official_nik_rejected(self):
        patient = patient_payload()
        patient["identifier"].append(patient["identifier"][0].copy())
        with self.assertRaises(ValueError):
            bridge._validate_patient(patient)

    def test_missing_nested_address_extension_rejected(self):
        patient = patient_payload()
        patient["address"][0]["extension"] = []
        with self.assertRaises(ValueError):
            bridge._validate_patient(patient)

    def test_invalid_calendar_birthdate_rejected(self):
        patient = patient_payload()
        patient["birthDate"] = "1990-99-99"
        with self.assertRaises(ValueError):
            bridge._validate_patient(patient)

    def test_non_patient_resource_rejected(self):
        with self.assertRaises(ValueError):
            bridge._validate_patient({"resourceType": "Observation"})

    def test_gender_outside_mpi_nik_values_rejected(self):
        patient = patient_payload()
        patient["gender"] = "unknown"
        with self.assertRaises(ValueError):
            bridge._validate_patient(patient)

    def test_wrong_administrative_code_extension_url_rejected(self):
        patient = patient_payload()
        patient["address"][0]["extension"][0]["url"] = "https://example.org/not-administrative-code"
        with self.assertRaises(ValueError):
            bridge._validate_patient(patient)

    def test_administrative_code_requires_value_code_for_each_part(self):
        patient = patient_payload()
        patient["address"][0]["extension"][0]["extension"][0]["valueCode"] = ""
        with self.assertRaises(ValueError):
            bridge._validate_patient(patient)

    def test_mpi_home_address_components_are_required(self):
        patient = patient_payload()
        patient["address"][0]["use"] = "work"
        with self.assertRaises(ValueError):
            bridge._validate_patient(patient)


class AssertionTests(unittest.TestCase):
    def setUp(self):
        self.secret = "test-bridge-assertion-secret-long-enough"
        self.now = 1_800_000_000
        self.patient = patient_payload()
        self.payload_hash = bridge._sha256(bridge._stable_json(self.patient))
        self.claims = {
            "iss": "satucore-patient-create", "aud": "satucore-patient-create-bridge",
            "purpose": "patient_create", "sub": "user-1", "tenant_id": "tenant-1",
            "role": "submitter", "organization_id": "org-1", "satusehat_organization_id": "sat-org-1",
            "patient_id": "patient-1", "fhir_resource_id": "resource-1", "approval_id": "approval-1",
            "transaction_id": "transaction-1", "idempotency_hash": bridge._sha256("idem-123456789012345"),
            "payload_hash": self.payload_hash, "nik_hash": bridge._sha256("1234567890123456"),
            "credential_fingerprint": bridge._sha256("client:secret"),
            "iat": self.now, "exp": self.now + 60
        }

    def test_valid_assertion(self):
        with mock.patch.object(bridge.time, "time", return_value=self.now + 1):
            claims = bridge._verify_assertion(signed(self.secret, self.claims), self.secret)
        self.assertEqual(claims["purpose"], "patient_create")

    def test_expired_assertion_rejected(self):
        with mock.patch.object(bridge.time, "time", return_value=self.now + 61):
            with self.assertRaises(ValueError):
                bridge._verify_assertion(signed(self.secret, self.claims), self.secret)

    def test_wrong_purpose_rejected(self):
        claims = dict(self.claims, purpose="mpi_lookup")
        with mock.patch.object(bridge.time, "time", return_value=self.now + 1):
            with self.assertRaises(ValueError):
                bridge._verify_assertion(signed(self.secret, claims), self.secret)

    def test_payload_tampering_changes_hash(self):
        changed = dict(self.patient)
        changed["gender"] = "male"
        self.assertNotEqual(self.payload_hash, bridge._sha256(bridge._stable_json(changed)))

    def test_cross_resource_assertion_is_bound(self):
        claims = dict(self.claims, fhir_resource_id="other-resource")
        with mock.patch.object(bridge.time, "time", return_value=self.now + 1):
            verified = bridge._verify_assertion(signed(self.secret, claims), self.secret)
        self.assertNotEqual(verified["fhir_resource_id"], "resource-1")


class ResponseMinimizationTests(unittest.TestCase):
    def test_extracts_only_remote_id_and_official_ihs(self):
        body = {"resourceType": "Patient", "id": "P123", "identifier": [
            {"system": bridge.IHS_SYSTEM, "use": "official", "value": "P123"},
            {"system": bridge.NIK_SYSTEM, "use": "official", "value": "1234567890123456"}
        ], "name": [{"text": "SHOULD NOT BE RETURNED"}]}
        self.assertEqual(bridge._extract_remote_identity(body), ("P123", "P123"))

    def test_missing_ihs_does_not_invent_one(self):
        body = {"resourceType": "Patient", "id": "P123", "identifier": []}
        self.assertEqual(bridge._extract_remote_identity(body), ("P123", None))

    def test_missing_remote_id_requires_reconciliation(self):
        body = {"resourceType": "Patient", "identifier": []}
        self.assertEqual(bridge._extract_remote_identity(body), (None, None))

    def test_readback_confirms_ihs_for_the_expected_patient(self):
        class ProviderResponse:
            def __init__(self, body): self.body = body
            def __enter__(self): return self
            def __exit__(self, *_args): return False
            def read(self, _limit): return json.dumps(self.body).encode()
        patient = patient_payload()
        patient["id"] = "P123"
        patient["identifier"].append({"system": bridge.IHS_SYSTEM, "use": "official", "value": "P123"})
        with mock.patch.object(bridge.time, "monotonic", return_value=100.0), \
             mock.patch.object(bridge.urllib.request, "urlopen", return_value=ProviderResponse(patient)) as upstream:
            result = bridge._readback_ihs("P123", patient_payload()["identifier"][0]["value"], "temporary-token", 110.0)
        self.assertEqual(result, "P123")
        self.assertEqual(upstream.call_args.args[0].get_method(), "GET")

    def test_readback_rejects_a_different_patient_nik(self):
        class ProviderResponse:
            def __enter__(self): return self
            def __exit__(self, *_args): return False
            def read(self, _limit):
                patient = patient_payload()
                patient["id"] = "P123"
                patient["identifier"][0]["value"] = "different-synthetic-value"
                patient["identifier"].append({"system": bridge.IHS_SYSTEM, "use": "official", "value": "P123"})
                return json.dumps(patient).encode()
        with mock.patch.object(bridge.time, "monotonic", return_value=100.0), \
             mock.patch.object(bridge.urllib.request, "urlopen", return_value=ProviderResponse()):
            with self.assertRaises(ValueError):
                bridge._readback_ihs("P123", patient_payload()["identifier"][0]["value"], "temporary-token", 110.0)


class HandlerFailClosedTests(unittest.TestCase):
    def test_bounded_timeout_never_exceeds_phase_ceiling(self):
        with mock.patch.object(bridge.time, "monotonic", return_value=100.0):
            self.assertEqual(bridge._bounded_timeout(110.0, 5), 5.0)
            self.assertEqual(bridge._bounded_timeout(102.0, 5), 2.0)

    def test_bounded_timeout_rejects_exhausted_budget(self):
        with mock.patch.object(bridge.time, "monotonic", return_value=110.0):
            with self.assertRaises(TimeoutError):
                bridge._bounded_timeout(110.0, 5)

    def test_missing_authorizer_context_rejected(self):
        result = bridge.lambda_handler({"headers": {}, "body": "{}"}, None)
        self.assertEqual(result["statusCode"], 403)

    def test_invalid_request_shape_rejected_before_provider_call(self):
        event = {
            "headers": {"x-satucore-local-organization-id": "org-1",
                        "x-satucore-organization-id": "sat-org-1",
                        "x-satucore-bridge-assertion": "x.y.z"},
            "requestContext": {"authorizer": {"lambda": {
                "tenant_id": "tenant-1", "user_id": "user-1", "role": "submitter"}}},
            "body": json.dumps({"operation": "patient_create"})
        }
        result = bridge.lambda_handler(event, None)
        self.assertEqual(result["statusCode"], 400)


    def _event(self, patient=None, claims=None, secret="test-bridge-assertion-secret-long-enough"):
        patient = patient or patient_payload()
        payload_hash = bridge._sha256(bridge._stable_json(patient))
        body = {
            "operation": "patient_create", "patient_id": "patient-1",
            "fhir_resource_id": "resource-1", "approval_id": "approval-1",
            "transaction_id": "transaction-1", "idempotency_key": "idem-123456789012345",
            "payload_hash": payload_hash, "patient": patient
        }
        claims = claims or {
            "iss": "satucore-patient-create", "aud": "satucore-patient-create-bridge",
            "purpose": "patient_create", "sub": "user-1", "tenant_id": "tenant-1",
            "role": "submitter", "organization_id": "org-1", "satusehat_organization_id": "sat-org-1",
            "patient_id": "patient-1", "fhir_resource_id": "resource-1", "approval_id": "approval-1",
            "transaction_id": "transaction-1", "idempotency_hash": bridge._sha256(body["idempotency_key"]),
            "payload_hash": payload_hash, "nik_hash": bridge._sha256("1234567890123456"),
            "credential_fingerprint": bridge._sha256("client:secret"),
            "iat": 1_800_000_000, "exp": 1_800_000_060
        }
        return {
            "headers": {
                "x-satucore-local-organization-id": "org-1",
                "x-satucore-organization-id": "sat-org-1",
                "x-satucore-bridge-assertion": signed(secret, claims)
            },
            "requestContext": {"authorizer": {"lambda": {
                "tenant_id": "tenant-1", "user_id": "user-1", "role": "submitter"}}},
            "body": json.dumps(body)
        }

    def test_full_success_returns_minimized_patient_identity(self):
        class ProviderResponse:
            def __init__(self, status, body): self.status, self.body = status, body
            def __enter__(self): return self
            def __exit__(self, *_args): return False
            def read(self, _limit): return json.dumps(self.body).encode()
        mpi_response = ProviderResponse(200, {"resourceType": "Bundle", "total": 0, "entry": []})
        patient_response = ProviderResponse(201, {
            "resourceType": "Patient", "id": "P123",
            "identifier": [
                {"system": bridge.NIK_SYSTEM, "use": "official", "value": patient_payload()["identifier"][0]["value"]},
                {"system": bridge.IHS_SYSTEM, "use": "official", "value": "P123"}
            ],
            "name": [{"text": "MUST NOT LEAK"}]
        })
        event = self._event()
        with mock.patch.object(bridge.time, "time", return_value=1_800_000_001), \
             mock.patch.object(bridge, "_read_assertion_secret", return_value="test-bridge-assertion-secret-long-enough"), \
             mock.patch.object(bridge, "_read_facility_secret", return_value=("client", "secret")), \
             mock.patch.object(bridge, "_post", return_value=(200, {"access_token": "temporary-token"})), \
             mock.patch.object(bridge.urllib.request, "urlopen", side_effect=[mpi_response, patient_response]):
            response = bridge.lambda_handler(event, None)
        self.assertEqual(response["statusCode"], 200)
        result = json.loads(response["body"])
        self.assertEqual(result["remote_patient_id"], "P123")
        self.assertEqual(result["ihs_number"], "P123")
        self.assertNotIn("MUST NOT LEAK", response["body"])
        self.assertNotIn("1234567890123456", response["body"])

    def test_cross_tenant_context_rejected(self):
        event = self._event()
        event["requestContext"]["authorizer"]["lambda"]["tenant_id"] = "tenant-other"
        with mock.patch.object(bridge.time, "time", return_value=1_800_000_001), \
             mock.patch.object(bridge, "_read_assertion_secret", return_value="test-bridge-assertion-secret-long-enough"):
            response = bridge.lambda_handler(event, None)
        self.assertEqual(response["statusCode"], 403)

    def test_payload_hash_mismatch_rejected(self):
        event = self._event()
        body = json.loads(event["body"])
        body["patient"]["gender"] = "male"
        event["body"] = json.dumps(body)
        with mock.patch.object(bridge.time, "time", return_value=1_800_000_001), \
             mock.patch.object(bridge, "_read_assertion_secret", return_value="test-bridge-assertion-secret-long-enough"):
            response = bridge.lambda_handler(event, None)
        self.assertEqual(response["statusCode"], 409)

    def test_unknown_provider_outcome_requires_reconciliation(self):
        class MpiResponse:
            status = 200
            def __enter__(self): return self
            def __exit__(self, *_args): return False
            def read(self, _limit): return json.dumps({"resourceType": "Bundle", "total": 0, "entry": []}).encode()
        event = self._event()
        with mock.patch.object(bridge.time, "time", return_value=1_800_000_001), \
             mock.patch.object(bridge, "_read_assertion_secret", return_value="test-bridge-assertion-secret-long-enough"), \
             mock.patch.object(bridge, "_read_facility_secret", return_value=("client", "secret")), \
             mock.patch.object(bridge, "_post", return_value=(200, {"access_token": "temporary-token"})), \
             mock.patch.object(bridge.urllib.request, "urlopen", side_effect=[MpiResponse(), TimeoutError()]):
            response = bridge.lambda_handler(event, None)
        self.assertEqual(response["statusCode"], 202)
        self.assertEqual(json.loads(response["body"])["stage"], "reconciliation_required")
    def test_final_mpi_match_blocks_patient_post(self):
        class MpiResponse:
            status = 200
            def __enter__(self): return self
            def __exit__(self, *_args): return False
            def read(self, _limit):
                return json.dumps({"resourceType": "Bundle", "total": 1, "entry": [
                    {"resource": {"resourceType": "Patient", "identifier": []}}
                ]}).encode()
        event = self._event()
        with mock.patch.object(bridge.time, "time", return_value=1_800_000_001), \
             mock.patch.object(bridge, "_read_assertion_secret", return_value="test-bridge-assertion-secret-long-enough"), \
             mock.patch.object(bridge, "_read_facility_secret", return_value=("client", "secret")), \
             mock.patch.object(bridge, "_post", return_value=(200, {"access_token": "temporary-token"})), \
             mock.patch.object(bridge.urllib.request, "urlopen", return_value=MpiResponse()) as upstream:
            response = bridge.lambda_handler(event, None)
        self.assertEqual(response["statusCode"], 409)
        self.assertEqual(json.loads(response["body"])["outcome"], "match_found")
        self.assertEqual(upstream.call_count, 1)

    def test_mpi_recheck_failure_never_attempts_patient_post(self):
        event = self._event()
        with mock.patch.object(bridge.time, "time", return_value=1_800_000_001), \
             mock.patch.object(bridge, "_read_assertion_secret", return_value="test-bridge-assertion-secret-long-enough"), \
             mock.patch.object(bridge, "_read_facility_secret", return_value=("client", "secret")), \
             mock.patch.object(bridge, "_post", return_value=(200, {"access_token": "temporary-token"})), \
             mock.patch.object(bridge.urllib.request, "urlopen", side_effect=TimeoutError()) as upstream:
            response = bridge.lambda_handler(event, None)
        self.assertEqual(response["statusCode"], 502)
        self.assertEqual(upstream.call_count, 1)
    def test_unreadable_success_response_requires_reconciliation(self):
        class MpiResponse:
            status = 200
            def __enter__(self): return self
            def __exit__(self, *_args): return False
            def read(self, _limit): return json.dumps({"resourceType": "Bundle", "total": 0, "entry": []}).encode()
        class BadPatientResponse:
            status = 201
            def __enter__(self): return self
            def __exit__(self, *_args): return False
            def read(self, _limit): return b"not-json"
        event = self._event()
        with mock.patch.object(bridge.time, "time", return_value=1_800_000_001), \
             mock.patch.object(bridge, "_read_assertion_secret", return_value="test-bridge-assertion-secret-long-enough"), \
             mock.patch.object(bridge, "_read_facility_secret", return_value=("client", "secret")), \
             mock.patch.object(bridge, "_post", return_value=(200, {"access_token": "temporary-token"})), \
             mock.patch.object(bridge.urllib.request, "urlopen", side_effect=[MpiResponse(), BadPatientResponse()]):
            response = bridge.lambda_handler(event, None)
        self.assertEqual(response["statusCode"], 202)
        self.assertEqual(json.loads(response["body"])["stage"], "reconciliation_required")

if __name__ == "__main__":
    unittest.main(verbosity=2)
