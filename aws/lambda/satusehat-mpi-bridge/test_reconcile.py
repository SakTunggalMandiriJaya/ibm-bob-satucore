import unittest

from reconcile import reconcile_candidates


LOCAL = {"nik": "1234567890123456", "name": "Ardianto Putra", "birth_date": "1992-01-09", "gender": "male"}


def patient(pid, *, name="Ardianto Putra", birth="1992-01-09", gender="male", ihs=None, active=True, nik="1234567890123456"):
    identifiers = [{"system": "https://fhir.kemkes.go.id/id/nik", "use": "official", "value": nik}]
    if ihs:
        identifiers.append({"system": "https://fhir.kemkes.go.id/id/ihs-number", "use": "official", "value": ihs})
    return {
        "resourceType": "Patient", "id": pid, "active": active,
        "name": [{"use": "official", "text": name}] if name is not None else [],
        "birthDate": birth, "gender": gender, "identifier": identifiers,
    }


class ReconciliationTests(unittest.TestCase):
    def test_single_full_match_with_ihs_auto_selects(self):
        result = reconcile_candidates(LOCAL, [patient("a", ihs="P123")])
        self.assertEqual(result["outcome"], "auto_selected")
        self.assertEqual(result["ihs_number"], "P123")
        self.assertEqual(result["selected_patient_reference"], "Patient/a")

    def test_incomplete_duplicate_and_one_full_ihs_record_auto_selects(self):
        incomplete = patient("b", name=None, ihs=None)
        result = reconcile_candidates(LOCAL, [incomplete, patient("a", ihs="P123")])
        self.assertEqual(result["outcome"], "auto_selected")
        self.assertEqual(result["ihs_number"], "P123")
        self.assertEqual(len(result["patient_references"]), 2)

    def test_two_records_same_ihs_auto_selects_single_ihs(self):
        result = reconcile_candidates(LOCAL, [patient("a", ihs="P123"), patient("b", ihs="P123")])
        self.assertEqual(result["outcome"], "auto_selected")
        self.assertEqual(result["ihs_number"], "P123")

    def test_different_ihs_numbers_are_conflict(self):
        result = reconcile_candidates(LOCAL, [patient("a", ihs="P123"), patient("b", ihs="P456")])
        self.assertEqual(result["outcome"], "identity_conflict")
        self.assertEqual(result["reason"], "multiple_distinct_ihs")
        self.assertEqual(result["distinct_ihs_count"], 2)
        self.assertIsNone(result["ihs_number"])

    def test_demographic_mismatch_blocks(self):
        result = reconcile_candidates(LOCAL, [patient("a", ihs="P123", birth="1991-01-09")])
        self.assertEqual(result["outcome"], "identity_conflict")
        self.assertEqual(result["reason"], "demographic_conflict")

    def test_nik_mismatch_blocks(self):
        result = reconcile_candidates(LOCAL, [patient("a", ihs="P123", nik="9999999999999999")])
        self.assertEqual(result["outcome"], "identity_conflict")
        self.assertEqual(result["reason"], "nik_conflict")

    def test_inactive_candidate_not_selected(self):
        result = reconcile_candidates(LOCAL, [patient("a", ihs="P123", active=False)])
        self.assertEqual(result["outcome"], "no_ihs_found")

    def test_no_ihs_returns_no_ihs(self):
        result = reconcile_candidates(LOCAL, [patient("a")])
        self.assertEqual(result["outcome"], "no_ihs_found")

    def test_missing_local_demographics_blocks(self):
        result = reconcile_candidates({**LOCAL, "gender": ""}, [patient("a", ihs="P123")])
        self.assertEqual(result["outcome"], "manual_review")

    def test_non_official_ihs_not_used(self):
        candidate = patient("a", ihs="P123")
        candidate["identifier"][1]["use"] = "secondary"
        result = reconcile_candidates(LOCAL, [candidate])
        self.assertEqual(result["outcome"], "no_ihs_found")


if __name__ == "__main__":
    unittest.main(verbosity=2)
