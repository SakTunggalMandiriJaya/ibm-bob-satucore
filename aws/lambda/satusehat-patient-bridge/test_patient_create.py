"""Regression tests for SATUSEHAT Patient IHS identifier extraction."""
import unittest

import patient_create


class PatientIhsIdentifierTests(unittest.TestCase):
    def test_extracts_ihs_using_current_satusehat_identifier_uri(self):
        response = {
            "id": "sandbox-patient-123",
            "identifier": [
                {
                    "system": "https://fhir.kemkes.go.id/id/nik",
                    "use": "official",
                    "value": "3174000000000001",
                },
                {
                    "system": "https://fhir.kemkes.go.id/id/patient-ihs-number",
                    "use": "official",
                    "value": "100000000000000001",
                },
            ],
        }
        remote_id, ihs = patient_create._extract_remote_identity(
            response, expected_nik="3174000000000001"
        )
        self.assertEqual(remote_id, "sandbox-patient-123")
        self.assertEqual(ihs, "100000000000000001")

    def test_rejects_legacy_ihs_identifier_uri(self):
        response = {
            "id": "sandbox-patient-123",
            "identifier": [
                {
                    "system": "https://fhir.kemkes.go.id/id/nik",
                    "use": "official",
                    "value": "3174000000000001",
                },
                {
                    "system": "https://fhir.kemkes.go.id/id/ihs-number",
                    "use": "official",
                    "value": "100000000000000001",
                },
            ],
        }
        remote_id, ihs = patient_create._extract_remote_identity(
            response, expected_nik="3174000000000001"
        )
        self.assertEqual(remote_id, "sandbox-patient-123")
        self.assertIsNone(ihs)

    def test_does_not_extract_ihs_when_nik_does_not_match(self):
        response = {
            "id": "sandbox-patient-123",
            "identifier": [
                {
                    "system": "https://fhir.kemkes.go.id/id/nik",
                    "use": "official",
                    "value": "3174000000000002",
                },
                {
                    "system": "https://fhir.kemkes.go.id/id/patient-ihs-number",
                    "use": "official",
                    "value": "100000000000000001",
                },
            ],
        }
        remote_id, ihs = patient_create._extract_remote_identity(
            response, expected_nik="3174000000000001"
        )
        self.assertEqual(remote_id, "sandbox-patient-123")
        self.assertIsNone(ihs)


if __name__ == "__main__":
    unittest.main()
