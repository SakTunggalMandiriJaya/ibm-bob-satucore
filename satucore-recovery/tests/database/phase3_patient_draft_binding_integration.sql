-- Phase 3 exact Patient Draft binding integration checks.
-- Reuses the disposable Phase 4A PostgreSQL fixture, then applies the
-- forward-ordered Phase 3 invalidation migration and exact-draft RPC correction.
\set ON_ERROR_STOP on
\ir phase4a_database_integration.sql
\ir ../../supabase/migrations/20261202110000_phase3_patient_draft_input_invalidation.sql
\ir ../../supabase/migrations/20261202120000_bind_patient_creation_to_exact_validated_draft.sql
\ir ../../supabase/migrations/20261202130000_phase3_validation_report_read_only_lock_fix.sql

-- The Phase 4A minimal fixture omits source_field although the application
-- and live field_mappings contract expose it. Add it for the Phase 3 check.
alter table public.field_mappings add column source_field text;
update public.field_mappings set source_field='Name'
 where id='70000000-0000-0000-0000-000000000001';

create table public.patients (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  organization_id uuid not null,
  local_mrn text,
  active boolean not null,
  name jsonb not null,
  birth_date date,
  administrative_gender text,
  telecom jsonb not null,
  addresses jsonb not null,
  source_identifiers jsonb not null,
  source_record_reference text,
  provenance jsonb not null
);

create table public.patient_identifiers (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  patient_id uuid not null,
  system text not null,
  value text not null,
  identifier_type text,
  is_primary boolean not null,
  verification_status text not null
);

create table public.patient_source_links (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  organization_id uuid not null,
  patient_id uuid not null,
  import_id uuid not null,
  import_row_id uuid not null,
  source_system_id uuid,
  source_record_key text,
  link_type text not null,
  created_by uuid not null
);

create table public.audit_logs (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  actor_user_id uuid not null,
  action text not null,
  entity_type text not null,
  entity_id text not null,
  outcome text not null,
  metadata jsonb not null
);

-- Match production least privilege: validation reports are append-only.
revoke all on public.patient_draft_validation_reports from authenticated;
grant select, insert on public.patient_draft_validation_reports to authenticated;

-- Prove the RPC works without UPDATE/DELETE privileges on the report table.
do $phase3_privileges$
begin
  if not has_table_privilege('authenticated', 'public.patient_draft_validation_reports', 'SELECT')
     or not has_table_privilege('authenticated', 'public.patient_draft_validation_reports', 'INSERT')
     or has_table_privilege('authenticated', 'public.patient_draft_validation_reports', 'UPDATE')
     or has_table_privilege('authenticated', 'public.patient_draft_validation_reports', 'DELETE') then
    raise exception 'ASSERTION FAILED: validation report privileges do not match append-only contract';
  end if;
end;
$phase3_privileges$;

grant select, insert on public.field_mappings to authenticated;
grant select, insert, update on public.patients, public.patient_identifiers,
  public.patient_source_links, public.fhir_resources, public.validation_results,
  public.audit_logs to authenticated;
grant usage, select on all sequences in schema public to authenticated;
grant execute on function public.create_patient_from_validated_import(
  uuid,uuid,uuid,uuid,uuid,jsonb,jsonb,jsonb,text
) to authenticated;

-- Restore the first source fixture to a valid, current Patient mapping.
update public.field_mappings
   set target_field = 'name', status = 'approved'
 where id = '70000000-0000-0000-0000-000000000001';

insert into public.patient_draft_validation_reports(
  id, tenant_id, import_id, import_row_id, row_number, validator,
  validator_version, conformance_scope, outcome, issues, payload_hash,
  input_hash, approved_mappings, created_by
) values (
  '60000000-0000-0000-0000-000000000001',
  '00000000-0000-0000-0000-000000000001',
  '30000000-0000-0000-0000-000000000001',
  '20000000-0000-0000-0000-000000000001',
  1, 'satucore-patient-local', '0.2.0',
  'local_deterministic_checks; fhir_r4_structure_partial; satusehat_profile_not_executed',
  'passed', '[]'::jsonb, repeat('a',64), repeat('b',64),
  '[{"source":"Name","target":"name","approved":true}]'::jsonb,
  '10000000-0000-0000-0000-000000000003'
);

update public.patient_drafts
   set status = 'validated',
       canonical_patient = '{"local_mrn":"MRN-PHASE3-001","active":true,"name":[{"text":"Synthetic Patient","use":"official"}],"birth_date":null,"administrative_gender":"unknown","telecom":[],"addresses":[],"source_identifiers":[],"provenance":{}}'::jsonb,
       fhir_patient = '{"resourceType":"Patient","active":true,"gender":"unknown","name":[{"use":"official","text":"Synthetic Patient"}]}'::jsonb,
       mapping_snapshot = '[{"source":"Name","target":"name","approved":true}]'::jsonb,
       payload_hash = repeat('a',64),
       input_hash = repeat('b',64),
       validation_report_id = '60000000-0000-0000-0000-000000000001',
       validated_at = now(),
       updated_by = '10000000-0000-0000-0000-000000000003'
 where id = '40000000-0000-0000-0000-000000000001';

set role authenticated;
set request.jwt.claim.sub = '10000000-0000-0000-0000-000000000003';

-- A report ID other than the one bound to the persisted draft must fail.
do $phase3$
begin
  begin
    perform public.create_patient_from_validated_import(
      '00000000-0000-0000-0000-000000000001',
      '80000000-0000-0000-0000-000000000002',
      '30000000-0000-0000-0000-000000000001',
      '20000000-0000-0000-0000-000000000001',
      '60000000-0000-0000-0000-000000000099',
      '{"local_mrn":"MRN-PHASE3-001","active":true,"name":[{"text":"Synthetic Patient","use":"official"}],"birth_date":null,"administrative_gender":"unknown","telecom":[],"addresses":[],"source_identifiers":[],"provenance":{}}'::jsonb,
      '{"resourceType":"Patient","active":true,"gender":"unknown","name":[{"use":"official","text":"Synthetic Patient"}]}'::jsonb,
      '[]'::jsonb, repeat('a',64)
    );
    raise exception 'ASSERTION FAILED: wrong validation report ID was accepted';
  exception when others then
    if sqlerrm = 'ASSERTION FAILED: wrong validation report ID was accepted' then raise; end if;
    if sqlerrm not like '%not currently validated against the supplied report%' then raise; end if;
  end;
end;
$phase3$;

-- A tampered canonical payload must fail even when the report is valid.
do $phase3$
begin
  begin
    perform public.create_patient_from_validated_import(
      '00000000-0000-0000-0000-000000000001',
      '80000000-0000-0000-0000-000000000002',
      '30000000-0000-0000-0000-000000000001',
      '20000000-0000-0000-0000-000000000001',
      '60000000-0000-0000-0000-000000000001',
      '{"local_mrn":"MRN-TAMPERED","active":true,"name":[],"source_identifiers":[]}'::jsonb,
      '{"resourceType":"Patient","active":true,"gender":"unknown","name":[{"use":"official","text":"Synthetic Patient"}]}'::jsonb,
      '[]'::jsonb, repeat('a',64)
    );
    raise exception 'ASSERTION FAILED: tampered canonical payload was accepted';
  exception when others then
    if sqlerrm = 'ASSERTION FAILED: tampered canonical payload was accepted' then raise; end if;
    if sqlerrm not like '%Submitted canonical Patient differs%' then raise; end if;
  end;
end;
$phase3$;

-- A tampered FHIR payload must fail.
do $phase3$
begin
  begin
    perform public.create_patient_from_validated_import(
      '00000000-0000-0000-0000-000000000001',
      '80000000-0000-0000-0000-000000000002',
      '30000000-0000-0000-0000-000000000001',
      '20000000-0000-0000-0000-000000000001',
      '60000000-0000-0000-0000-000000000001',
      '{"local_mrn":"MRN-PHASE3-001","active":true,"name":[{"text":"Synthetic Patient","use":"official"}],"birth_date":null,"administrative_gender":"unknown","telecom":[],"addresses":[],"source_identifiers":[],"provenance":{}}'::jsonb,
      '{"resourceType":"Patient","active":true,"gender":"female"}'::jsonb,
      '[]'::jsonb, repeat('a',64)
    );
    raise exception 'ASSERTION FAILED: tampered FHIR payload was accepted';
  exception when others then
    if sqlerrm = 'ASSERTION FAILED: tampered FHIR payload was accepted' then raise; end if;
    if sqlerrm not like '%Submitted FHIR Patient differs%' then raise; end if;
  end;
end;
$phase3$;

-- Exact validated payload and report create one canonical Patient atomically.
select public.create_patient_from_validated_import(
  '00000000-0000-0000-0000-000000000001',
  '80000000-0000-0000-0000-000000000002',
  '30000000-0000-0000-0000-000000000001',
  '20000000-0000-0000-0000-000000000001',
  '60000000-0000-0000-0000-000000000001',
  '{"local_mrn":"MRN-PHASE3-001","active":true,"name":[{"text":"Synthetic Patient","use":"official"}],"birth_date":null,"administrative_gender":"unknown","telecom":[],"addresses":[],"source_identifiers":[],"provenance":{}}'::jsonb,
  '{"resourceType":"Patient","active":true,"gender":"unknown","name":[{"use":"official","text":"Synthetic Patient"}]}'::jsonb,
  '[]'::jsonb, repeat('a',64)
);

do $phase3$
begin
  if (select count(*) from public.patients where source_record_reference = 'import_rows/20000000-0000-0000-0000-000000000001') <> 1 then
    raise exception 'ASSERTION FAILED: exactly one canonical Patient was not created';
  end if;
  if (select count(*) from public.patient_source_links where import_row_id = '20000000-0000-0000-0000-000000000001') <> 1 then
    raise exception 'ASSERTION FAILED: source lineage link was not created exactly once';
  end if;
  if not exists (
    select 1 from public.audit_logs
     where action = 'canonical_patient_created'
       and metadata->>'validation_report_id' = '60000000-0000-0000-0000-000000000001'
       and metadata->>'patient_draft_id' = '40000000-0000-0000-0000-000000000001'
  ) then
    raise exception 'ASSERTION FAILED: Patient creation audit does not retain draft/report lineage';
  end if;
end;
$phase3$;

-- A warning-only validation report is accepted for explicit human approval.
-- This proves warning lifecycle parity without weakening error-level blocking.
insert into public.data_imports(id, tenant_id, organization_id, source_system_id)
values ('30000000-0000-0000-0000-000000000004','00000000-0000-0000-0000-000000000001','80000000-0000-0000-0000-000000000002','90000000-0000-0000-0000-000000000001');

insert into public.import_rows(id, tenant_id, import_id, row_number, source_record_key, original_data)
values ('20000000-0000-0000-0000-000000000004','00000000-0000-0000-0000-000000000001','30000000-0000-0000-0000-000000000004',1,'phase3-warning-approval-row','{"Name":"Warning Approval Patient"}');

insert into public.field_mappings(id, tenant_id, import_id, target_resource, target_field, status, source_field)
values ('70000000-0000-0000-0000-000000000006','00000000-0000-0000-0000-000000000001','30000000-0000-0000-0000-000000000004','Patient','name','approved','Name');

insert into public.patient_draft_validation_reports(
  id, tenant_id, import_id, import_row_id, row_number, validator,
  validator_version, conformance_scope, outcome, issues, payload_hash,
  input_hash, approved_mappings, created_by
) values (
  '60000000-0000-0000-0000-000000000004',
  '00000000-0000-0000-0000-000000000001',
  '30000000-0000-0000-0000-000000000004',
  '20000000-0000-0000-0000-000000000004',
  1, 'satucore-patient-local', '0.2.0',
  'local_deterministic_checks; fhir_r4_structure_partial; satusehat_profile_not_executed',
  'warning', '[{"code":"TEST_WARNING","severity":"warning","message":"Synthetic warning"}]'::jsonb,
  repeat('e',64), repeat('f',64),
  '[{"source":"Name","target":"name","approved":true}]'::jsonb,
  '10000000-0000-0000-0000-000000000003'
);

insert into public.patient_drafts(
  id, tenant_id, import_id, import_row_id, row_number, revision, status,
  canonical_patient, fhir_patient, mapping_snapshot, payload_hash, input_hash,
  validation_report_id, validated_at, created_by, updated_by
) values (
  '40000000-0000-0000-0000-000000000004',
  '00000000-0000-0000-0000-000000000001',
  '30000000-0000-0000-0000-000000000004',
  '20000000-0000-0000-0000-000000000004',
  1, 1, 'warning',
  '{"local_mrn":"MRN-PHASE3-WARN-APPROVE","active":true,"name":[{"text":"Warning Approval Patient","use":"official"}],"birth_date":null,"administrative_gender":"unknown","telecom":[],"addresses":[],"source_identifiers":[],"provenance":{}}'::jsonb,
  '{"resourceType":"Patient","active":true,"gender":"unknown","name":[{"use":"official","text":"Warning Approval Patient"}]}'::jsonb,
  '[{"source":"Name","target":"name","approved":true}]'::jsonb,
  repeat('e',64), repeat('f',64),
  '60000000-0000-0000-0000-000000000004', now(),
  '10000000-0000-0000-0000-000000000003',
  '10000000-0000-0000-0000-000000000003'
);

select public.create_patient_from_validated_import(
  '00000000-0000-0000-0000-000000000001',
  '80000000-0000-0000-0000-000000000002',
  '30000000-0000-0000-0000-000000000004',
  '20000000-0000-0000-0000-000000000004',
  '60000000-0000-0000-0000-000000000004',
  '{"local_mrn":"MRN-PHASE3-WARN-APPROVE","active":true,"name":[{"text":"Warning Approval Patient","use":"official"}],"birth_date":null,"administrative_gender":"unknown","telecom":[],"addresses":[],"source_identifiers":[],"provenance":{}}'::jsonb,
  '{"resourceType":"Patient","active":true,"gender":"unknown","name":[{"use":"official","text":"Warning Approval Patient"}]}'::jsonb,
  '[{"code":"TEST_WARNING","severity":"warning","message":"Synthetic warning"}]'::jsonb,
  repeat('e',64)
);

do $phase3$
begin
  if (select count(*) from public.patients where source_record_reference = 'import_rows/20000000-0000-0000-0000-000000000004') <> 1 then
    raise exception 'ASSERTION FAILED: warning-only Patient approval did not create exactly one Patient';
  end if;
  if not exists (
    select 1 from public.audit_logs
     where action = 'canonical_patient_created'
       and metadata->>'validation_outcome' = 'warning'
       and metadata->>'validation_report_id' = '60000000-0000-0000-0000-000000000004'
  ) then
    raise exception 'ASSERTION FAILED: warning approval outcome was not captured in audit lineage';
  end if;
end;
$phase3$;

-- A warning report containing any error severity must remain blocked.
insert into public.data_imports(id, tenant_id, organization_id, source_system_id)
values ('30000000-0000-0000-0000-000000000005','00000000-0000-0000-0000-000000000001','80000000-0000-0000-0000-000000000002','90000000-0000-0000-0000-000000000001');

insert into public.import_rows(id, tenant_id, import_id, row_number, source_record_key, original_data)
values ('20000000-0000-0000-0000-000000000005','00000000-0000-0000-0000-000000000001','30000000-0000-0000-0000-000000000005',1,'phase3-warning-error-row','{"Name":"Blocked Warning Patient"}');

insert into public.field_mappings(id, tenant_id, import_id, target_resource, target_field, status, source_field)
values ('70000000-0000-0000-0000-000000000007','00000000-0000-0000-0000-000000000001','30000000-0000-0000-0000-000000000005','Patient','name','approved','Name');

insert into public.patient_draft_validation_reports(
  id, tenant_id, import_id, import_row_id, row_number, validator,
  validator_version, conformance_scope, outcome, issues, payload_hash,
  input_hash, approved_mappings, created_by
) values (
  '60000000-0000-0000-0000-000000000005',
  '00000000-0000-0000-0000-000000000001',
  '30000000-0000-0000-0000-000000000005',
  '20000000-0000-0000-0000-000000000005',
  1, 'satucore-patient-local', '0.2.0',
  'local_deterministic_checks; fhir_r4_structure_partial; satusehat_profile_not_executed',
  'warning', '[{"code":"TEST_ERROR","severity":"error","message":"Synthetic blocking error"},{"code":"TEST_WARNING","severity":"warning","message":"Synthetic warning"}]'::jsonb,
  repeat('1',64), repeat('2',64),
  '[{"source":"Name","target":"name","approved":true}]'::jsonb,
  '10000000-0000-0000-0000-000000000003'
);

insert into public.patient_drafts(
  id, tenant_id, import_id, import_row_id, row_number, revision, status,
  canonical_patient, fhir_patient, mapping_snapshot, payload_hash, input_hash,
  validation_report_id, validated_at, created_by, updated_by
) values (
  '40000000-0000-0000-0000-000000000005',
  '00000000-0000-0000-0000-000000000001',
  '30000000-0000-0000-0000-000000000005',
  '20000000-0000-0000-0000-000000000005',
  1, 1, 'warning',
  '{"local_mrn":"MRN-PHASE3-WARN-ERROR","active":true,"name":[{"text":"Blocked Warning Patient","use":"official"}],"birth_date":null,"administrative_gender":"unknown","telecom":[],"addresses":[],"source_identifiers":[],"provenance":{}}'::jsonb,
  '{"resourceType":"Patient","active":true,"gender":"unknown","name":[{"use":"official","text":"Blocked Warning Patient"}]}'::jsonb,
  '[{"source":"Name","target":"name","approved":true}]'::jsonb,
  repeat('1',64), repeat('2',64),
  '60000000-0000-0000-0000-000000000005', now(),
  '10000000-0000-0000-0000-000000000003',
  '10000000-0000-0000-0000-000000000003'
);

do $phase3$
begin
  begin
    perform public.create_patient_from_validated_import(
      '00000000-0000-0000-0000-000000000001',
      '80000000-0000-0000-0000-000000000002',
      '30000000-0000-0000-0000-000000000005',
      '20000000-0000-0000-0000-000000000005',
      '60000000-0000-0000-0000-000000000005',
      '{"local_mrn":"MRN-PHASE3-WARN-ERROR","active":true,"name":[{"text":"Blocked Warning Patient","use":"official"}],"birth_date":null,"administrative_gender":"unknown","telecom":[],"addresses":[],"source_identifiers":[],"provenance":{}}'::jsonb,
      '{"resourceType":"Patient","active":true,"gender":"unknown","name":[{"use":"official","text":"Blocked Warning Patient"}]}'::jsonb,
      '[{"code":"TEST_ERROR","severity":"error","message":"Synthetic blocking error"},{"code":"TEST_WARNING","severity":"warning","message":"Synthetic warning"}]'::jsonb,
      repeat('1',64)
    );
    raise exception 'ASSERTION FAILED: warning report containing an error was approved';
  exception when others then
    if sqlerrm = 'ASSERTION FAILED: warning report containing an error was approved' then raise; end if;
    if sqlerrm not like '%Patient validation report issues or outcome are inconsistent%' then raise; end if;
  end;
end;
$phase3$;

-- A second warning draft with two NIK identifiers must be rejected as ambiguous.
insert into public.data_imports(id, tenant_id, organization_id, source_system_id)
values ('30000000-0000-0000-0000-000000000003','00000000-0000-0000-0000-000000000001','80000000-0000-0000-0000-000000000002','90000000-0000-0000-0000-000000000001');

insert into public.import_rows(id, tenant_id, import_id, row_number, source_record_key, original_data)
values ('20000000-0000-0000-0000-000000000003','00000000-0000-0000-0000-000000000001','30000000-0000-0000-0000-000000000003',1,'phase3-warning-row','{"Name":"Warning Patient"}');

insert into public.field_mappings(id, tenant_id, import_id, target_resource, target_field, status, source_field)
values ('70000000-0000-0000-0000-000000000005','00000000-0000-0000-0000-000000000001','30000000-0000-0000-0000-000000000003','Patient','name','approved','Name');

insert into public.patient_draft_validation_reports(
  id, tenant_id, import_id, import_row_id, row_number, validator,
  validator_version, conformance_scope, outcome, issues, payload_hash,
  input_hash, approved_mappings, created_by
) values (
  '60000000-0000-0000-0000-000000000003',
  '00000000-0000-0000-0000-000000000001',
  '30000000-0000-0000-0000-000000000003',
  '20000000-0000-0000-0000-000000000003',
  1, 'satucore-patient-local', '0.2.0',
  'local_deterministic_checks; fhir_r4_structure_partial; satusehat_profile_not_executed',
  'warning', '[{"code":"TEST_WARNING","severity":"warning","message":"Synthetic warning"}]'::jsonb,
  repeat('c',64), repeat('d',64),
  '[{"source":"Name","target":"name","approved":true}]'::jsonb,
  '10000000-0000-0000-0000-000000000003'
);

insert into public.patient_drafts(
  id, tenant_id, import_id, import_row_id, row_number, revision, status,
  canonical_patient, fhir_patient, mapping_snapshot, payload_hash, input_hash,
  validation_report_id, validated_at, created_by, updated_by
) values (
  '40000000-0000-0000-0000-000000000003',
  '00000000-0000-0000-0000-000000000001',
  '30000000-0000-0000-0000-000000000003',
  '20000000-0000-0000-0000-000000000003',
  1, 1, 'warning',
  '{"local_mrn":"MRN-PHASE3-WARN","active":true,"name":[{"text":"Warning Patient","use":"official"}],"birth_date":null,"administrative_gender":"unknown","telecom":[],"addresses":[],"source_identifiers":[{"system":"urn:satucore:source-nik","value":"1111111111111111"},{"system":"urn:satucore:source-nik","value":"2222222222222222"}],"provenance":{}}'::jsonb,
  '{"resourceType":"Patient","active":true,"gender":"unknown","name":[{"use":"official","text":"Warning Patient"}]}'::jsonb,
  '[{"source":"Name","target":"name","approved":true}]'::jsonb,
  repeat('c',64), repeat('d',64),
  '60000000-0000-0000-0000-000000000003', now(),
  '10000000-0000-0000-0000-000000000003',
  '10000000-0000-0000-0000-000000000003'
);

do $phase3$
begin
  begin
    perform public.create_patient_from_validated_import(
      '00000000-0000-0000-0000-000000000001',
      '80000000-0000-0000-0000-000000000002',
      '30000000-0000-0000-0000-000000000003',
      '20000000-0000-0000-0000-000000000003',
      '60000000-0000-0000-0000-000000000003',
      '{"local_mrn":"MRN-PHASE3-WARN","active":true,"name":[{"text":"Warning Patient","use":"official"}],"birth_date":null,"administrative_gender":"unknown","telecom":[],"addresses":[],"source_identifiers":[{"system":"urn:satucore:source-nik","value":"1111111111111111"},{"system":"urn:satucore:source-nik","value":"2222222222222222"}],"provenance":{}}'::jsonb,
      '{"resourceType":"Patient","active":true,"gender":"unknown","name":[{"use":"official","text":"Warning Patient"}]}'::jsonb,
      '[{"code":"TEST_WARNING","severity":"warning","message":"Synthetic warning"}]'::jsonb,
      repeat('c',64)
    );
    raise exception 'ASSERTION FAILED: ambiguous NIK values were accepted';
  exception when others then
    if sqlerrm = 'ASSERTION FAILED: ambiguous NIK values were accepted' then raise; end if;
    if sqlerrm not like '%NIK_AMBIGUOUS%' then raise; end if;
  end;
end;
$phase3$;

reset role;
reset request.jwt.claim.sub;

select 'Phase 3 Patient Draft binding integration checks passed' as result;
