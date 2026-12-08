"""Deterministic SATUSEHAT MPI candidate reconciliation.

No fuzzy matching: incomplete duplicate candidates may coexist with a single
fully matching candidate, but conflicting populated identity fields block
automatic linking. No raw demographic values are returned in the decision.
"""
import re
import unicodedata

NIK_SYSTEM = "https://fhir.kemkes.go.id/id/nik"
IHS_SYSTEMS = {
    "https://fhir.kemkes.go.id/id/ihs-number",
    "https://fhir.kemkes.go.id/id/patient-ihs-number",
}


def _norm_text(value):
    if not isinstance(value, str):
        return None
    value = unicodedata.normalize("NFKC", value)
    value = " ".join(value.split()).casefold()
    return value or None


def _human_name(value):
    if isinstance(value, str):
        return _norm_text(value)
    if not isinstance(value, list):
        return None
    names = [item for item in value if isinstance(item, dict)]
    official = [item for item in names if item.get("use") == "official"]
    candidates = official or names
    values = []
    for item in candidates:
        text = _norm_text(item.get("text"))
        if text:
            values.append(text)
            continue
        parts = []
        for key in ("prefix", "given", "family", "suffix"):
            part = item.get(key)
            if isinstance(part, list):
                parts.extend(str(v) for v in part if isinstance(v, str))
            elif isinstance(part, str):
                parts.append(part)
        joined = _norm_text(" ".join(parts))
        if joined:
            values.append(joined)
    unique = set(values)
    return next(iter(unique)) if len(unique) == 1 else None


def _identifiers(patient, system):
    found = set()
    identifiers = patient.get("identifier")
    if not isinstance(identifiers, list):
        return found
    for identifier in identifiers:
        if not isinstance(identifier, dict) or identifier.get("system") != system or identifier.get("use") != "official":
            continue
        value = identifier.get("value")
        if isinstance(value, str) and value.strip():
            found.add(value.strip())
    return found


def reconcile_candidates(local, patients):
    """Return a PHI-free decision and selected IHS/Patient reference, if safe."""
    required = ("nik", "name", "birth_date", "gender")
    if not isinstance(local, dict) or any(not isinstance(local.get(k), str) or not local[k].strip() for k in required):
        return {"outcome": "manual_review", "reason": "local_identity_incomplete", "match_count": len(patients or []), "ihs_number": None, "patient_references": []}
    if not isinstance(patients, list):
        return {"outcome": "manual_review", "reason": "invalid_candidate_set", "match_count": 0, "ihs_number": None, "patient_references": []}

    local_nik = local["nik"].strip()
    local_name = _norm_text(local["name"])
    local_birth = local["birth_date"].strip()
    local_gender = local["gender"].strip().casefold()
    eligible = []
    compatible = []
    distinct_ihs = set()
    refs = []

    for patient in patients:
        if not isinstance(patient, dict) or patient.get("resourceType") != "Patient":
            return {"outcome": "manual_review", "reason": "invalid_patient_resource", "match_count": len(patients), "ihs_number": None, "patient_references": []}
        patient_id = patient.get("id")
        if isinstance(patient_id, str) and patient_id:
            refs.append("Patient/" + patient_id)
        nik_values = _identifiers(patient, NIK_SYSTEM)
        ihs_values = set()
        for system in IHS_SYSTEMS:
            ihs_values.update(_identifiers(patient, system))
        distinct_ihs.update(ihs_values)

        # A returned record must not contradict the queried NIK.
        if len(nik_values) > 1 or (nik_values and local_nik not in nik_values):
            return {"outcome": "identity_conflict", "reason": "nik_conflict", "match_count": len(patients), "ihs_number": None, "patient_references": sorted(set(refs))}
        if not nik_values:
            continue

        name = _human_name(patient.get("name"))
        birth = patient.get("birthDate") if isinstance(patient.get("birthDate"), str) else None
        gender = patient.get("gender") if isinstance(patient.get("gender"), str) else None
        present = [name is not None, birth is not None, gender is not None]
        matches = [
            name == local_name if name is not None else None,
            birth == local_birth if birth is not None else None,
            gender.casefold() == local_gender if gender is not None else None,
        ]
        if any(value is False for value in matches):
            # Same NIK but contradictory populated demographics is a hard stop.
            return {"outcome": "identity_conflict", "reason": "demographic_conflict", "match_count": len(patients), "ihs_number": None, "patient_references": sorted(set(refs))}
        if all(present) and all(value is True for value in matches):
            if patient.get("active") is False:
                continue
            if len(ihs_values) > 1:
                return {"outcome": "identity_conflict", "reason": "multiple_ihs_on_one_resource", "match_count": len(patients), "distinct_ihs_count": len(distinct_ihs), "ihs_number": None, "patient_references": sorted(set(refs))}
            eligible.append((next(iter(ihs_values), None), patient_id))
        else:
            compatible.append(patient_id)

    # Distinct IHS across all returned records is a conflict, even if only one
    # candidate otherwise appears complete.
    if len(distinct_ihs) > 1:
        return {"outcome": "identity_conflict", "reason": "multiple_distinct_ihs", "match_count": len(patients), "distinct_ihs_count": len(distinct_ihs), "ihs_number": None, "patient_references": sorted(set(refs))}
    if not eligible:
        return {"outcome": "no_ihs_found", "reason": "no_fully_matching_active_record", "match_count": len(patients), "ihs_number": None, "patient_references": sorted(set(refs))}
    ihs_values = {item[0] for item in eligible if item[0]}
    if len(ihs_values) != 1:
        return {"outcome": "no_ihs_found", "reason": "no_unique_ihs", "match_count": len(patients), "ihs_number": None, "patient_references": sorted(set(refs))}
    if len(eligible) > 1 and any(not item[0] for item in eligible):
        return {"outcome": "manual_review", "reason": "multiple_full_candidates", "match_count": len(patients), "ihs_number": None, "patient_references": sorted(set(refs))}
    selected = next(iter(ihs_values))
    return {
        "outcome": "auto_selected",
        "reason": "single_unique_ihs_on_fully_matching_active_record",
        "match_count": len(patients),
        "ihs_number": selected,
        "selected_patient_reference": next(("Patient/" + item[1] for item in eligible if item[0] == selected and isinstance(item[1], str)), None),
        "patient_references": sorted(set(refs)),
    }
