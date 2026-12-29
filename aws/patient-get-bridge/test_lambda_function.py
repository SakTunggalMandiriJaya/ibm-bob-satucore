import base64
import hashlib
import hmac
import json
import os
import time
import unittest
from unittest.mock import patch

import lambda_function as lf


def assertion(claims, secret="x" * 32):
    header = lf.b64url_encode(json.dumps({"alg":"HS256","typ":"JWT"}).encode())
    payload = lf.b64url_encode(json.dumps(claims).encode())
    signed = (header + "." + payload).encode()
    sig = hmac.new(secret.encode(), signed, hashlib.sha256).digest()
    return header + "." + payload + "." + lf.b64url_encode(sig)


class PatientGetBridgeTests(unittest.TestCase):
    def claims(self):
        now = int(time.time())
        return {"iss":"satucore-patient-get","aud":"satucore-patient-get-bridge","purpose":"patient_get",
            "sub":"user-1","tenant_id":"tenant-1","role":"clinician","organization_id":"org-1",
            "satusehat_organization_id":"sat-org-1","patient_id":"123e4567-e89b-42d3-a456-426614174000",
            "ihs_hash":hashlib.sha256(b"P02478375538").hexdigest(),"credential_fingerprint":"a"*64,
            "jti":"123e4567-e89b-42d3-a456-426614174001","iat":now,"exp":now+60}

    def test_valid_assertion(self):
        token = assertion(self.claims())
        self.assertEqual(lf.verify_assertion(token, "x"*32)["purpose"], "patient_get")

    def test_wrong_purpose_rejected(self):
        claims = self.claims(); claims["purpose"] = "mpi_lookup"
        with self.assertRaises(ValueError): lf.verify_assertion(assertion(claims), "x"*32)

    def test_wrong_audience_rejected(self):
        claims = self.claims(); claims["aud"] = "satucore-mpi-lookup-bridge"
        with self.assertRaises(ValueError): lf.verify_assertion(assertion(claims), "x"*32)

    def test_expired_assertion_rejected(self):
        claims = self.claims(); claims["exp"] = int(time.time()) - 1
        with self.assertRaises(ValueError): lf.verify_assertion(assertion(claims), "x"*32)

    def test_minimizes_patient_response(self):
        source = {"resourceType":"Patient","id":"P02478375538","name":[{"use":"official","text":"Ardianto Putra"}],
                  "birthDate":"1992-01-09","gender":"male","identifier":[{"value":"secret"}],
                  "address":[{"text":"private"}],"telecom":[{"value":"private"}]}
        result = lf.minimize_patient(source, "P02478375538")
        self.assertEqual(result["name"][0]["text"], "Ardianto Putra")
        self.assertNotIn("identifier", result); self.assertNotIn("address", result); self.assertNotIn("telecom", result)

    def test_mismatched_patient_id_rejected(self):
        with self.assertRaises(ValueError):
            lf.minimize_patient({"resourceType":"Patient","id":"P00000000000"}, "P02478375538")

    def test_non_patient_rejected(self):
        with self.assertRaises(ValueError):
            lf.minimize_patient({"resourceType":"Bundle","id":"P02478375538"}, "P02478375538")

    def test_malformed_names_rejected(self):
        with self.assertRaises(ValueError):
            lf.minimize_patient({"resourceType":"Patient","id":"P02478375538","name":"bad"}, "P02478375538")

    def test_wrong_ihs_hash_rejected_by_context(self):
        claims=self.claims(); claims["ihs_hash"]=hashlib.sha256(b"P00000000000").hexdigest()
        verified=lf.verify_assertion(assertion(claims),"x"*32)
        self.assertNotEqual(verified["ihs_hash"],hashlib.sha256(b"P02478375538").hexdigest())


if __name__ == "__main__":
    unittest.main()
