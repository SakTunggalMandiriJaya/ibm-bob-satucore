import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

describe('P0-1 patient creation integrity migration', () => {
  const migrationPath = join(
    process.cwd(),
    'supabase',
    'migrations',
    '20261118170000_p0_1_bind_patient_creation_to_validated_draft.sql'
  );

  const sql = readFileSync(migrationPath, 'utf8');

  it('locks the persisted Patient draft before creation', () => {
    expect(sql).toMatch(/from public\.patient_drafts[\s\S]*?for update/i);
  });

  it('requires the draft to be validated', () => {
    expect(sql).toMatch(/v_draft\.status is distinct from 'validated'/i);
  });

  it('binds the draft to the exact validation report', () => {
    expect(sql).toMatch(/v_draft\.validation_report_id is distinct from p_validation_report_id/i);
  });

  it('rejects canonical data different from the validated draft', () => {
    expect(sql).toMatch(/v_draft\.canonical_patient is distinct from p_canonical/i);
  });

  it('rejects FHIR data different from the validated draft', () => {
    expect(sql).toMatch(/v_draft\.fhir_patient is distinct from p_fhir_patient/i);
  });

  it('binds draft payload and input hashes to validation evidence', () => {
    expect(sql).toMatch(/v_draft\.payload_hash is distinct from v_report\.payload_hash/i);
    expect(sql).toMatch(/v_draft\.input_hash is distinct from v_report\.input_hash/i);
  });

  it('binds approved mapping snapshot to the validation report', () => {
    expect(sql).toMatch(/v_draft\.mapping_snapshot is distinct from v_report\.approved_mappings/i);
  });

  it('binds submitted FHIR hash to the validated draft', () => {
    expect(sql).toMatch(/p_fhir_payload_hash is distinct from v_draft\.payload_hash/i);
  });

  it('rejects substituted validation issues', () => {
    expect(sql).toMatch(/p_issues is distinct from v_report\.issues/i);
  });

  it('performs integrity checks before inserting a canonical Patient', () => {
    const integrityCheck = sql.indexOf('v_draft.fhir_patient is distinct from p_fhir_patient');
    const patientInsert = sql.indexOf('insert into public.patients(');

    expect(integrityCheck).toBeGreaterThan(-1);
    expect(patientInsert).toBeGreaterThan(-1);
    expect(integrityCheck).toBeLessThan(patientInsert);
  });

  it('preserves tenant role authorization', () => {
    expect(sql).toMatch(/private\.has_tenant_role/i);
    expect(sql).toMatch(/tenant_admin.*clinic_admin.*data_manager/i);
  });

  it('preserves identity-review blocking', () => {
    expect(sql).toMatch(/processing_status = 'identity_review'/i);
    expect(sql).toMatch(/decision = 'pending'/i);
  });

  it('preserves source-row duplicate protection', () => {
    expect(sql).toMatch(/patient_source_links[\s\S]*?already linked to a Patient/i);
  });

  it('preserves MRN conflict protection', () => {
    expect(sql).toMatch(/MRN_CONFLICT/i);
    expect(sql).toMatch(/pg_advisory_xact_lock/i);
  });

  it('preserves authenticated-only RPC execution', () => {
    expect(sql).toMatch(/revoke all on function[\s\S]*?from public, anon/i);
    expect(sql).toMatch(/grant execute on function[\s\S]*?to authenticated/i);
  });
});

describe('Patient FHIR NIK consistency migration', () => {
  const migrationPath = join(
    process.cwd(),
    'supabase',
    'migrations',
    '20261207080000_guard_patient_fhir_nik_identifier.sql'
  );

  const sql = readFileSync(migrationPath, 'utf8');

  it('guards Patient FHIR inserts and updates at the database boundary', () => {
    expect(sql).toMatch(/before insert or update of tenant_id, patient_id, resource_type, payload/i);
    expect(sql).toMatch(/on public\.fhir_resources/i);
  });

  it('requires the official SATUSEHAT NIK to match the canonical source NIK', () => {
    expect(sql).toContain("urn:satucore:source-nik");
    expect(sql).toContain("https://fhir.kemkes.go.id/id/nik");
    expect(sql).toMatch(/identifier\.value->>'use' = 'official'/i);
    expect(sql).toMatch(/identifier\.value->>'value'.*v_source_nik/i);
  });

  it('rejects an outbound NIK when the canonical source has no approved NIK', () => {
    expect(sql).toMatch(/elsif v_fhir_nik_count <> 0 then[\s\S]*?cannot contain a SATUSEHAT NIK without an approved canonical source NIK/i);
  });

  it('keeps the trigger function inaccessible to direct client invocation', () => {
    expect(sql).toMatch(/revoke all on function private\.guard_patient_fhir_nik_identifier\(\) from public, anon, authenticated/i);
  });
});

describe('integration transaction ledger read-only migration', () => {
  const migrationPath = join(
    process.cwd(),
    'supabase',
    'migrations',
    '20261207080100_transaction_ledger_client_read_only.sql'
  );

  const sql = readFileSync(migrationPath, 'utf8');

  it('removes authenticated client write policies', () => {
    expect(sql).toMatch(/drop policy if exists role_insert on public\.integration_transactions/i);
    expect(sql).toMatch(/drop policy if exists role_update on public\.integration_transactions/i);
    expect(sql).toMatch(/drop policy if exists role_delete on public\.integration_transactions/i);
  });

  it('revokes client writes and preserves authenticated tenant-scoped reads', () => {
    expect(sql).toMatch(/revoke all privileges on table public\.integration_transactions[\s\S]*?from anon, authenticated/i);
    expect(sql).toMatch(/grant select on table public\.integration_transactions to authenticated/i);
    expect(sql).toMatch(/alter table public\.integration_transactions enable row level security/i);
  });

  it('does not revoke server-side service-role access', () => {
    expect(sql).not.toMatch(/revoke[\s\S]*?service_role/i);
    expect(sql).not.toMatch(/grant[\s\S]*?service_role/i);
  });
});

describe('data import processed-row counter migration', () => {
  const migrationPath = join(
    process.cwd(),
    'supabase',
    'migrations',
    '20261207080200_sync_data_import_processed_rows.sql'
  );

  const sql = readFileSync(migrationPath, 'utf8');

  it('maintains the counter when source-row processing status changes', () => {
    expect(sql).toMatch(/after insert or delete or update of tenant_id, import_id, processing_status/i);
    expect(sql).toContain("new.processing_status = 'processed'");
    expect(sql).toContain("old.processing_status = 'processed'");
  });

  it('scopes counter updates by both import and tenant', () => {
    expect(sql).toMatch(/where id = new\.import_id\s+and tenant_id = new\.tenant_id/i);
    expect(sql).toMatch(/where id = old\.import_id\s+and tenant_id = old\.tenant_id/i);
  });

  it('reconciles previously incorrect counters from persisted import rows', () => {
    expect(sql).toMatch(/update public\.data_imports di[\s\S]*?count\(\*\)::integer[\s\S]*?ir\.processing_status = 'processed'/i);
  });

  it('keeps the counter trigger function inaccessible to direct client invocation', () => {
    expect(sql).toMatch(/revoke all on function private\.sync_data_import_processed_rows\(\) from public, anon, authenticated/i);
  });
});
