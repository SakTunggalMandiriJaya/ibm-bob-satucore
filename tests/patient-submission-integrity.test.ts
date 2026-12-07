import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

describe("P1.1 actual FHIR payload integrity", () => {
  const source = readFileSync(
    join(process.cwd(), "supabase", "functions", "satusehat-patient-submit", "index.ts"),
    "utf8"
  );

  it("uses stable recursive JSON serialization for hash calculation", () => {
    expect(source).toContain("function stableJson(value: unknown): string");
    expect(source).toContain("Object.entries(value as Record<string, unknown>).sort");
  });

  it("calculates SHA-256 from the actual stored payload", () => {
    expect(source).toContain("const computedHash=await sha256(stableJson(resource.payload));");
  });

  it("compares calculated payload hash against the stored hash", () => {
    expect(source).toContain("if (computedHash!==actualHash)");
    expect(source).toContain("Actual FHIR payload differs from its stored integrity hash");
  });

  it("rejects payload integrity mismatch with HTTP 409", () => {
    expect(source).toMatch(/if \(computedHash!==actualHash\).*?409\);/);
  });


  it("requires the SATUSEHAT Patient profile in metadata and the FHIR payload", () => {
    expect(source).toContain("const patientProfileUrl=\"https://fhir.kemkes.go.id/r4/StructureDefinition/Patient\"");
    expect(source).toContain("hasPatientProfile(resource.profile_urls)");
    expect(source).toContain("hasPatientProfile(resource.payload?.meta?.profile)");
  });

  it("requires an official 16-digit NIK or NIK-Ibu before any outbound request", () => {
    expect(source).toContain("https://fhir.kemkes.go.id/id/nik");
    expect(source).toContain("https://fhir.kemkes.go.id/id/nik-ibu");
    expect(source).toContain('identifier?.use==="official"');
    expect(source).toContain('/^[0-9]{16}$/');
    expect(source).toContain("SATUSEHAT Patient creation requires an official 16-digit NIK or NIK-Ibu identifier");
    expect(source.indexOf("const hasOfficialNationalIdentifier")).toBeLessThan(source.indexOf("fetch(tokenUrl"));
  });


  it("verifies the outbound NIK against the tenant-scoped canonical Patient lineage", () => {
    expect(source).toContain('from("patients").select("source_identifiers")');
    expect(source).toContain('identifier?.system==="urn:satucore:source-nik"');
    expect(source).toContain('identifier?.system==="https://fhir.kemkes.go.id/id/nik"');
    expect(source).toContain("FHIR Patient NIK does not match the canonical source-NIK lineage");
    expect(source).toContain("canonicalNikIdentifiers[0].value.trim()!==fhirNikIdentifiers[0].value.trim()");
  });

  it("performs integrity verification before OAuth network request", () => {
    const integrityCheck = source.indexOf("const computedHash=await sha256(stableJson(resource.payload));");
    const oauthFetch = source.indexOf("fetch(tokenUrl");

    expect(integrityCheck).toBeGreaterThan(-1);
    expect(oauthFetch).toBeGreaterThan(-1);
    expect(integrityCheck).toBeLessThan(oauthFetch);
  });
});