-- Patient correction atomic application hardening
-- Additive migration. Review and apply in a single transaction.
-- Target: Supabase project vffribtxjxzkydfwrqre
--
-- Public RPC remains SECURITY INVOKER. The narrowly scoped implementation lives
-- in the non-exposed private schema and performs explicit auth/tenant checks.
-- Existing Patient/FHIR lineage behavior and immutable request evidence are preserved.

begin;

create or replace function public.enforce_patient_correction_request_integrity()
returns trigger
language plpgsql
set search_path = ''
as $function$
begin
  if not exists (
    select 1 from public.patients p
    where p.id = new.patient_id and p.tenant_id = new.tenant_id
  ) then
    raise exception 'Patient does not belong to the correction request tenant';
  end if;

  if new.fhir_resource_id is not null and not exists (
    select 1 from public.fhir_resources fr
    where fr.id = new.fhir_resource_id
      and fr.tenant_id = new.tenant_id
      and fr.patient_id = new.patient_id
      and fr.resource_type = 'Patient'
  ) then
    raise exception 'FHIR resource does not belong to the selected Patient and tenant';
  end if;

  if tg_op = 'INSERT' then
    if new.status is distinct from 'pending'
      or new.reviewed_by is not null
      or new.reviewed_at is not null
      or new.applied_at is not null
      or new.applied_by is not null
      or new.resulting_fhir_resource_id is not null then
      raise exception 'New correction requests must start pending and unreviewed';
    end if;
  elsif tg_op = 'UPDATE' then
    -- Original request evidence is immutable for every state transition.
    if new.tenant_id is distinct from old.tenant_id
      or new.patient_id is distinct from old.patient_id
      or new.fhir_resource_id is distinct from old.fhir_resource_id
      or new.field_path is distinct from old.field_path
      or new.original_value is distinct from old.original_value
      or new.proposed_value is distinct from old.proposed_value
      or new.reason is distinct from old.reason
      or new.requested_by is distinct from old.requested_by
      or new.created_at is distinct from old.created_at then
      raise exception 'Correction request evidence is immutable after submission';
    end if;

    if old.status = 'pending' then
      if new.status not in ('approved', 'rejected')
        or new.reviewed_by is distinct from (select auth.uid())
        or new.reviewed_at is null
        or new.applied_at is distinct from old.applied_at
        or new.applied_by is distinct from old.applied_by
        or new.resulting_fhir_resource_id is distinct from old.resulting_fhir_resource_id then
        raise exception 'Pending correction requests may only receive a human review decision';
      end if;
    elsif old.status = 'approved' and old.applied_at is null then
      if new.status is distinct from old.status
        or new.reviewed_by is distinct from old.reviewed_by
        or new.reviewed_at is distinct from old.reviewed_at
        or new.review_comment is distinct from old.review_comment
        or new.applied_at is null
        or new.applied_by is distinct from (select auth.uid())
        or new.resulting_fhir_resource_id is null
        or not exists (
          select 1 from public.fhir_resources fr
          where fr.id = new.resulting_fhir_resource_id
            and fr.tenant_id = new.tenant_id
            and fr.patient_id = new.patient_id
            and fr.resource_type = 'Patient'
            and fr.status = 'draft'
        ) then
        raise exception 'Approved correction requests may only record a valid application result';
      end if;
    else
      raise exception 'Only pending requests may be reviewed and approved requests may be applied once';
    end if;
  end if;

  return new;
end;
$function$;

-- Authenticated users may decide requests, but cannot write application receipts.
revoke update on table public.patient_correction_requests from authenticated;
revoke update (applied_at, applied_by, resulting_fhir_resource_id)
  on table public.patient_correction_requests from authenticated;
grant update (status, reviewed_by, reviewed_at, review_comment)
  on table public.patient_correction_requests to authenticated;

-- Internal implementation: not exposed through the Supabase Data API.
create or replace function private.apply_approved_patient_name_correction_internal(p_request_id uuid)
returns table (
  request_id uuid,
  patient_id uuid,
  fhir_resource_id uuid,
  application_status text
)
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_user_id uuid := auth.uid();
  v_request public.patient_correction_requests%rowtype;
  v_patient public.patients%rowtype;
  v_old_fhir public.fhir_resources%rowtype;
  v_current_name text;
  v_new_name text;
  v_canonical_name jsonb;
  v_payload jsonb;
  v_new_resource_id uuid;
  v_updated_rows integer;
begin
  if v_user_id is null then
    raise exception 'Authentication required';
  end if;

  select * into v_request
  from public.patient_correction_requests
  where id = p_request_id
  for update;

  if not found then raise exception 'Correction request not found'; end if;
  if v_request.status <> 'approved' then
    raise exception 'Only an approved correction request can be applied';
  end if;
  if v_request.applied_at is not null then
    raise exception 'This correction request has already been applied';
  end if;
  if v_request.field_path <> 'Patient.name' then
    raise exception 'This application function supports Patient.name only';
  end if;

  if not private.has_tenant_role(
    v_request.tenant_id,
    array['tenant_admin', 'clinic_admin', 'data_manager']::text[]
  ) then
    raise exception 'Insufficient tenant role to apply a Patient correction';
  end if;

  select * into v_patient
  from public.patients
  where id = v_request.patient_id and tenant_id = v_request.tenant_id
  for update;
  if not found then raise exception 'Patient not found in the correction request tenant'; end if;

  v_current_name := coalesce((
    select string_agg(coalesce(n->>'text', concat_ws(' ', n->>'given', n->>'family')), ', ')
    from jsonb_array_elements(v_patient.name) as n
  ), '');

  if v_request.original_value is distinct from to_jsonb(v_current_name) then
    raise exception 'Patient name changed after the proposal was created; a new review request is required';
  end if;

  if jsonb_typeof(v_request.proposed_value) is distinct from 'string' then
    raise exception 'Proposed Patient.name must be a string';
  end if;
  v_new_name := btrim(v_request.proposed_value #>> '{}');
  if v_new_name is null or v_new_name = '' then
    raise exception 'Proposed Patient.name cannot be empty';
  end if;

  select * into v_old_fhir
  from public.fhir_resources
  where tenant_id = v_request.tenant_id
    and patient_id = v_request.patient_id
    and resource_type = 'Patient'
    and status = 'draft'
  order by generated_at desc
  limit 1
  for update;
  if not found then raise exception 'No FHIR Patient draft exists; correction cannot be applied'; end if;

  v_canonical_name := jsonb_build_array(jsonb_build_object('text', v_new_name, 'use', 'official'));
  v_payload := jsonb_set(v_old_fhir.payload, '{name}', v_canonical_name, true);

  update public.patients
  set name = v_canonical_name,
      provenance = jsonb_set(
        coalesce(provenance, '{}'::jsonb),
        '{last_human_correction}',
        jsonb_build_object(
          'request_id', v_request.id,
          'field_path', v_request.field_path,
          'applied_by', v_user_id,
          'applied_at', now(),
          'reason', v_request.reason,
          'source_preserved', true
        ),
        true
      ),
      updated_at = now()
  where id = v_patient.id and tenant_id = v_request.tenant_id;

  get diagnostics v_updated_rows = row_count;
  if v_updated_rows <> 1 then
    raise exception 'Patient correction did not update exactly one Patient';
  end if;

  insert into public.fhir_resources (
    tenant_id, patient_id, resource_type, fhir_version, profile_urls,
    payload, payload_hash, status, source_record_reference, created_by
  ) values (
    v_request.tenant_id, v_request.patient_id, 'Patient', v_old_fhir.fhir_version,
    v_old_fhir.profile_urls, v_payload, null, 'draft',
    v_old_fhir.source_record_reference, v_user_id
  ) returning id into v_new_resource_id;

  insert into public.validation_results (
    tenant_id, fhir_resource_id, validator, validator_version,
    conformance_scope, outcome, issues
  ) values (
    v_request.tenant_id, v_new_resource_id, 'satucore-correction-gate',
    '0.1.0', 'fhir_r4', 'warning',
    jsonb_build_array(jsonb_build_object(
      'code', 'REVALIDATION_REQUIRED',
      'severity', 'warning',
      'message', 'A new Patient FHIR draft was generated after the approved name correction. Run the full FHIR R4 and SATUSEHAT Patient profile validation before approval or transmission.'
    ))
  );

  update public.patient_correction_requests
  set applied_at = now(), applied_by = v_user_id,
      resulting_fhir_resource_id = v_new_resource_id
  where id = v_request.id and tenant_id = v_request.tenant_id
    and status = 'approved' and applied_at is null;

  get diagnostics v_updated_rows = row_count;
  if v_updated_rows <> 1 then
    raise exception 'Correction request application receipt was not recorded exactly once';
  end if;

  insert into public.audit_logs (
    tenant_id, actor_user_id, action, entity_type, entity_id, outcome, metadata
  ) values (
    v_request.tenant_id, v_user_id, 'patient_correction_applied',
    'patient_correction_request', v_request.id::text, 'success',
    jsonb_build_object(
      'patient_id', v_request.patient_id,
      'field_path', v_request.field_path,
      'resulting_fhir_resource_id', v_new_resource_id,
      'previous_fhir_resource_id', v_old_fhir.id,
      'source_record_unchanged', true,
      'validation_status', 'revalidation_required'
    )
  );

  return query
  select v_request.id, v_request.patient_id, v_new_resource_id,
         'applied_draft_requires_revalidation'::text;
end;
$function$;

-- Public PostgREST endpoint is invoker-rights only; it delegates to private implementation.
create or replace function public.apply_approved_patient_name_correction(p_request_id uuid)
returns table (
  request_id uuid,
  patient_id uuid,
  fhir_resource_id uuid,
  application_status text
)
language plpgsql
security invoker
set search_path = ''
as $function$
begin
  if (select auth.uid()) is null then
    raise exception 'Authentication required';
  end if;

  return query
  select *
  from private.apply_approved_patient_name_correction_internal(p_request_id);
end;
$function$;

revoke all on function public.apply_approved_patient_name_correction(uuid) from public;
revoke all on function public.apply_approved_patient_name_correction(uuid) from anon;
grant execute on function public.apply_approved_patient_name_correction(uuid) to authenticated;

revoke all on function private.apply_approved_patient_name_correction_internal(uuid) from public;
revoke all on function private.apply_approved_patient_name_correction_internal(uuid) from anon;
grant usage on schema private to authenticated, service_role;
grant execute on function private.apply_approved_patient_name_correction_internal(uuid) to authenticated, service_role;

commit;
