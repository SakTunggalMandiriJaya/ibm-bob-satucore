-- Phase 3 integrity correction: bind canonical Patient creation to the exact
-- persisted, validated Patient Draft and its immutable validation report.
-- Forward-only and signature-compatible with the existing frontend RPC caller.
-- This migration does not submit data to SATUSEHAT.

begin;

create or replace function public.create_patient_from_validated_import(
  p_tenant_id uuid,
  p_organization_id uuid,
  p_import_id uuid,
  p_import_row_id uuid,
  p_validation_report_id uuid,
  p_canonical jsonb,
  p_fhir_patient jsonb,
  p_issues jsonb,
  p_fhir_payload_hash text
)
returns jsonb
language plpgsql
security invoker
set search_path to ''
as $function$
declare
  v_user_id uuid := auth.uid();
  v_row public.import_rows%rowtype;
  v_import public.data_imports%rowtype;
  v_draft public.patient_drafts%rowtype;
  v_report public.patient_draft_validation_reports%rowtype;
  v_patient_id uuid;
  v_resource_id uuid;
  v_link_id uuid;
  v_mrn text;
  v_nik text;
  v_nik_count integer;
  v_mapping_count integer;
  v_outcome text;
  v_source_reference text;
begin
  if v_user_id is null then
    raise exception 'Authentication required';
  end if;

  if not private.has_tenant_role(
    p_tenant_id,
    array['tenant_admin','clinic_admin','data_manager']::text[]
  ) then
    raise exception 'Not authorized for this clinic';
  end if;

  if jsonb_typeof(p_canonical) is distinct from 'object'
     or jsonb_typeof(p_fhir_patient) is distinct from 'object'
     or p_fhir_patient->>'resourceType' is distinct from 'Patient'
     or jsonb_typeof(p_issues) is distinct from 'array' then
    raise exception 'Canonical Patient, FHIR Patient or issues payload has invalid shape';
  end if;

  if p_fhir_payload_hash is null
     or p_fhir_payload_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'Invalid FHIR payload hash';
  end if;

  -- Preserve the established lock order: import, source row, then draft.
  select * into v_import
  from public.data_imports
  where id = p_import_id
    and tenant_id = p_tenant_id
    and organization_id = p_organization_id
  for update;
  if not found then
    raise exception 'Import does not belong to this tenant and Organization';
  end if;

  select * into v_row
  from public.import_rows
  where id = p_import_row_id
    and import_id = p_import_id
    and tenant_id = p_tenant_id
  for update;
  if not found then
    raise exception 'Source row does not belong to this tenant and import';
  end if;

  -- Lock the one authoritative draft for this exact source row.
  select * into v_draft
  from public.patient_drafts d
  where d.tenant_id = p_tenant_id
    and d.import_id = p_import_id
    and d.import_row_id = p_import_row_id
    and d.row_number = v_row.row_number
  for update;
  if not found then
    raise exception 'A persisted Patient Draft is required';
  end if;

  if v_draft.status not in ('validated','warning')
     or v_draft.validation_report_id is distinct from p_validation_report_id
     or v_draft.validated_at is null then
    raise exception 'Patient Draft is not currently validated against the supplied report';
  end if;

  -- Identity review remains a hard stop.
  if v_row.processing_status = 'identity_review'
     or exists (
       select 1
       from public.patient_identity_review_requests r
       where r.tenant_id = p_tenant_id
         and r.import_id = p_import_id
         and r.import_row_id = p_import_row_id
         and r.decision = 'pending'
     ) then
    raise exception 'Identity review is pending; Patient creation is blocked until a human decision';
  end if;

  -- Lock and load the immutable report bound to this draft and source row.
  select * into v_report
  from public.patient_draft_validation_reports r
  where r.id = p_validation_report_id
    and r.tenant_id = p_tenant_id
    and r.import_id = p_import_id
    and r.import_row_id = p_import_row_id
    and r.row_number = v_row.row_number
  -- Immutable report is read-only; do not request a row lock that requires UPDATE privilege.
  -- The import, source row and Patient Draft are already locked above.
  ;
  if not found then
    raise exception 'A matching Patient validation report is required';
  end if;

  if (v_draft.status = 'validated' and v_report.outcome <> 'passed')
     or (v_draft.status = 'warning' and v_report.outcome <> 'warning')
     or v_report.outcome not in ('passed','warning') then
    raise exception 'Patient Draft status and validation report outcome do not agree';
  end if;

  if v_report.validator is distinct from 'satucore-patient-local'
     or v_report.validator_version is distinct from '0.2.0'
     or v_report.conformance_scope is distinct from
       'local_deterministic_checks; fhir_r4_structure_partial; satusehat_profile_not_executed' then
    raise exception 'Validation report does not have the required Patient validator identity and scope';
  end if;

  -- Bind report lineage to the persisted draft, including the JS-generated
  -- SHA-256 values. Source/mapping mutations must invalidate the draft via
  -- the existing database invalidation triggers before this point.
  if v_report.payload_hash is distinct from v_draft.payload_hash
     or v_report.input_hash is distinct from v_draft.input_hash
     or v_report.approved_mappings is distinct from v_draft.mapping_snapshot then
    raise exception 'Validation report does not match the current Patient Draft lineage';
  end if;

  -- Confirm the persisted mapping snapshot still describes the current
  -- approved Patient mappings (including explicit unmapped exclusions).
  if jsonb_typeof(v_draft.mapping_snapshot) is distinct from 'array' then
    raise exception 'Patient Draft mapping snapshot is invalid';
  end if;

  select count(*) into v_mapping_count
  from public.field_mappings fm
  where fm.tenant_id = p_tenant_id
    and fm.import_id = p_import_id
    and fm.target_resource = 'Patient';

  if jsonb_array_length(v_draft.mapping_snapshot) <> v_mapping_count
     or exists (
       select 1
       from jsonb_array_elements(v_draft.mapping_snapshot) snap(value)
       where coalesce((snap.value->>'approved')::boolean, false) is not true
          or not exists (
            select 1
            from public.field_mappings fm
            where fm.tenant_id = p_tenant_id
              and fm.import_id = p_import_id
              and fm.target_resource = 'Patient'
              and fm.source_field = snap.value->>'source'
              and (case when fm.target_field = 'unmapped' then '—' else fm.target_field end) = snap.value->>'target'
              and fm.status = 'approved'
          )
     )
     or exists (
       select 1
       from public.field_mappings fm
       where fm.tenant_id = p_tenant_id
         and fm.import_id = p_import_id
         and fm.target_resource = 'Patient'
         and not exists (
           select 1
           from jsonb_array_elements(v_draft.mapping_snapshot) snap(value)
           where snap.value->>'source' = fm.source_field
             and snap.value->>'target' = case when fm.target_field = 'unmapped' then '—' else fm.target_field end
             and coalesce((snap.value->>'approved')::boolean, false) is true
         )
     ) then
    raise exception 'Current approved Patient mappings differ from the validated draft snapshot';
  end if;

  -- Exact payload equality prevents a valid report being paired with
  -- different canonical or FHIR content.
  if p_canonical is distinct from v_draft.canonical_patient then
    raise exception 'Submitted canonical Patient differs from the validated Patient Draft';
  end if;
  if p_fhir_patient is distinct from v_draft.fhir_patient then
    raise exception 'Submitted FHIR Patient differs from the validated Patient Draft';
  end if;
  if p_fhir_payload_hash is distinct from v_draft.payload_hash then
    raise exception 'Submitted FHIR hash does not match the validated Patient Draft';
  end if;

  if jsonb_typeof(v_report.issues) is distinct from 'array'
     or p_issues is distinct from v_report.issues
     or (v_report.outcome = 'passed' and jsonb_array_length(v_report.issues) <> 0)
     or (v_report.outcome = 'warning' and (
       jsonb_array_length(v_report.issues) = 0
       or exists (
         select 1
         from jsonb_array_elements(v_report.issues) issue(value)
         where issue.value->>'severity' = 'error'
       )
       or not exists (
         select 1
         from jsonb_array_elements(v_report.issues) issue(value)
         where issue.value->>'severity' = 'warning'
       )
     )) then
    raise exception 'Patient validation report issues or outcome are inconsistent';
  end if;

  -- Prevent duplicate source links and Patients for this source row.
  if exists (
    select 1 from public.patient_source_links
    where tenant_id = p_tenant_id and import_row_id = p_import_row_id
  ) then
    raise exception 'This source row is already linked to a Patient';
  end if;

  v_source_reference := 'import_rows/' || p_import_row_id::text;
  if exists (
    select 1 from public.patients
    where tenant_id = p_tenant_id and source_record_reference = v_source_reference
  ) then
    raise exception 'This source row already has a canonical Patient';
  end if;

  v_mrn := nullif(btrim(p_canonical->>'local_mrn'), '');

  if jsonb_typeof(coalesce(p_canonical->'source_identifiers','[]'::jsonb)) is distinct from 'array' then
    raise exception 'Canonical source_identifiers must be an array';
  end if;

  select count(*) into v_nik_count
  from jsonb_array_elements(coalesce(p_canonical->'source_identifiers','[]'::jsonb)) identifiers(identifier)
  where identifiers.identifier->>'system' = 'urn:satucore:source-nik';

  if v_nik_count > 1 then
    raise exception 'NIK_AMBIGUOUS: Canonical Patient contains multiple source NIK identifiers';
  end if;

  if v_nik_count = 1 then
    select nullif(btrim(identifiers.identifier->>'value'), '')
      into v_nik
    from jsonb_array_elements(coalesce(p_canonical->'source_identifiers','[]'::jsonb)) identifiers(identifier)
    where identifiers.identifier->>'system' = 'urn:satucore:source-nik';
  end if;

  if v_nik_count = 1 and (v_nik is null or v_nik !~ '^[0-9]{16}$') then
    raise exception 'NIK_INVALID_FORMAT: The canonical NIK must contain exactly 16 digits';
  end if;

  if v_mrn is not null then
    perform pg_advisory_xact_lock(hashtextextended(
      p_tenant_id::text || ':' || p_organization_id::text || ':' || v_mrn, 0
    ));
    if exists (
      select 1 from public.patients
      where tenant_id = p_tenant_id
        and organization_id = p_organization_id
        and local_mrn = v_mrn
    ) then
      raise exception 'MRN_CONFLICT: This source MRN already exists in this clinic. Identity review is required.';
    end if;
  end if;

  if v_nik is not null then
    perform pg_advisory_xact_lock(hashtextextended(
      p_tenant_id::text || ':urn:satucore:source-nik:' || v_nik, 0
    ));
    if exists (
      select 1 from public.patient_identifiers
      where tenant_id = p_tenant_id
        and system = 'urn:satucore:source-nik'
        and value = v_nik
    ) then
      raise exception 'NIK_CONFLICT: This NIK is already recorded for another Patient in this tenant. Human identity review is required.';
    end if;
  end if;

  insert into public.patients(
    tenant_id, organization_id, local_mrn, active, name, birth_date,
    administrative_gender, telecom, addresses, source_identifiers,
    source_record_reference, provenance
  ) values (
    p_tenant_id, p_organization_id, v_mrn,
    coalesce((p_canonical->>'active')::boolean, true),
    coalesce(p_canonical->'name','[]'::jsonb),
    nullif(p_canonical->>'birth_date','')::date,
    nullif(p_canonical->>'administrative_gender',''),
    coalesce(p_canonical->'telecom','[]'::jsonb),
    coalesce(p_canonical->'addresses','[]'::jsonb),
    coalesce(p_canonical->'source_identifiers','[]'::jsonb),
    v_source_reference, coalesce(p_canonical->'provenance','{}'::jsonb)
  ) returning id into v_patient_id;

  if v_mrn is not null then
    insert into public.patient_identifiers(
      tenant_id, patient_id, system, value, identifier_type, is_primary, verification_status
    ) values (
      p_tenant_id, v_patient_id, 'urn:satucore:source-mrn', v_mrn, 'MR', true, 'unverified'
    );
  end if;

  if v_nik is not null then
    insert into public.patient_identifiers(
      tenant_id, patient_id, system, value, identifier_type, is_primary, verification_status
    ) values (
      p_tenant_id, v_patient_id, 'urn:satucore:source-nik', v_nik, null, false, 'unverified'
    );
  end if;

  insert into public.fhir_resources(
    tenant_id, patient_id, resource_type, fhir_version, profile_urls,
    payload, payload_hash, status, source_record_reference, created_by
  ) values (
    p_tenant_id, v_patient_id, 'Patient', '4.0.1',
    array['https://fhir.kemkes.go.id/r4/StructureDefinition/Patient'],
    v_draft.fhir_patient, v_draft.payload_hash, 'draft', v_source_reference, v_user_id
  ) returning id into v_resource_id;

  v_outcome := v_report.outcome;

  insert into public.validation_results(
    tenant_id, fhir_resource_id, validator, validator_version,
    conformance_scope, outcome, issues
  ) values (
    p_tenant_id, v_resource_id, v_report.validator, v_report.validator_version,
    v_report.conformance_scope, v_outcome, v_report.issues
  );

  insert into public.patient_source_links(
    tenant_id, organization_id, patient_id, import_id, import_row_id,
    source_system_id, source_record_key, link_type, created_by
  ) values (
    p_tenant_id, p_organization_id, v_patient_id, p_import_id, p_import_row_id,
    v_import.source_system_id, v_row.source_record_key, 'new_patient', v_user_id
  ) returning id into v_link_id;

  update public.import_rows
  set normalized_data = v_draft.canonical_patient,
      processing_status = 'processed',
      issues = v_report.issues
  where id = p_import_row_id and tenant_id = p_tenant_id;

  insert into public.audit_logs(
    tenant_id, actor_user_id, action, entity_type, entity_id, outcome, metadata
  ) values (
    p_tenant_id, v_user_id, 'canonical_patient_created', 'patient',
    v_patient_id::text, 'success',
    jsonb_build_object(
      'fhir_resource_id', v_resource_id,
      'source_link_id', v_link_id,
      'import_id', p_import_id,
      'import_row_id', p_import_row_id,
      'validation_outcome', v_outcome,
      'validation_report_id', p_validation_report_id,
      'patient_draft_id', v_draft.id,
      'patient_draft_revision', v_draft.revision,
      'payload_hash', v_draft.payload_hash,
      'input_hash', v_draft.input_hash,
      'source_nik_recorded', (v_nik is not null)
    )
  );

  return jsonb_build_object(
    'patient_id', v_patient_id,
    'resource_id', v_resource_id,
    'source_link_id', v_link_id,
    'outcome', v_outcome
  );
end;
$function$;

-- Keep authenticated as the user-JWT execution path. service_role is retained
-- for compatibility with the existing grant contract; auth.uid() still
-- requires a user JWT and the function does not bypass RLS.
revoke all on function public.create_patient_from_validated_import(
  uuid, uuid, uuid, uuid, uuid, jsonb, jsonb, jsonb, text
) from public, anon;

grant execute on function public.create_patient_from_validated_import(
  uuid, uuid, uuid, uuid, uuid, jsonb, jsonb, jsonb, text
) to authenticated, service_role;

comment on function public.create_patient_from_validated_import(
  uuid, uuid, uuid, uuid, uuid, jsonb, jsonb, jsonb, text
) is
  'Creates a canonical Patient only from the exact locked validated Patient Draft and immutable matching validation report; no SATUSEHAT transmission.';

commit;
