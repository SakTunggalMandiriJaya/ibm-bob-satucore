-- MPI lookup responses use /ihs-number; persisted Patient.identifier uses /patient-ihs-number.
-- Refuse ambiguous backfills rather than silently creating duplicate/cross-patient links.
do $$
begin
  if exists (
    select 1
    from public.patient_identifiers legacy
    join public.patient_identifiers canonical
      on canonical.tenant_id = legacy.tenant_id
     and canonical.value = legacy.value
     and canonical.system = 'https://fhir.kemkes.go.id/id/patient-ihs-number'
    where legacy.system = 'https://fhir.kemkes.go.id/id/ihs-number'
  ) then
    raise exception 'IHS identifier URI migration blocked: a canonical Patient IHS identifier already exists for a legacy value';
  end if;
end;
$$;

update public.patient_identifiers
set system = 'https://fhir.kemkes.go.id/id/patient-ihs-number'
where system = 'https://fhir.kemkes.go.id/id/ihs-number';

-- Standardize persisted SATUSEHAT Patient identifiers on the Patient resource mapping.
-- MPI lookup responses retain their separate /ihs-number URI; Patient.identifier uses /patient-ihs-number.
create or replace function public.confirm_satusehat_patient_ihs(
  p_tenant_id uuid,
  p_patient_id uuid,
  p_organization_id uuid,
  p_connection_id uuid,
  p_ihs_number text,
  p_actor_user_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_patient public.patients%rowtype;
  v_existing public.patient_identifiers%rowtype;
begin
  if p_ihs_number is null or p_ihs_number !~ '^[A-Za-z0-9]{1,64}$' then
    raise exception 'Invalid IHS Number format';
  end if;

  if not exists (
    select 1
    from public.tenant_members tm
    where tm.tenant_id = p_tenant_id
      and tm.user_id = p_actor_user_id
      and tm.status = 'active'
      and tm.role = any (array['tenant_admin','clinic_admin','data_manager','clinician','reviewer']::text[])
  ) then
    raise exception 'Active authorized tenant membership required';
  end if;

  select p.* into v_patient
  from public.patients p
  where p.id = p_patient_id
    and p.tenant_id = p_tenant_id
    and p.organization_id = p_organization_id
    and p.active = true
  for update;

  if not found then
    raise exception 'Active Patient not found in the requested tenant and Organization';
  end if;

  if not exists (
    select 1
    from public.satusehat_connections c
    where c.id = p_connection_id
      and c.tenant_id = p_tenant_id
      and c.organization_id = p_organization_id
      and c.environment = 'sandbox'
      and c.connection_status = 'tested'
  ) then
    raise exception 'A tested Sandbox connection for the Patient Organization is required';
  end if;

  select pi.* into v_existing
  from public.patient_identifiers pi
  where pi.tenant_id = p_tenant_id
    and pi.system = 'https://fhir.kemkes.go.id/id/patient-ihs-number'
    and pi.value = p_ihs_number
  for update;

  if found and v_existing.patient_id <> p_patient_id then
    raise exception 'IHS Number is already linked to another local Patient';
  elsif found then
    update public.patient_identifiers
      set verification_status = 'verified',
          assigner = 'SATUSEHAT MPI'
    where id = v_existing.id
      and tenant_id = p_tenant_id
      and patient_id = p_patient_id;
  else
    insert into public.patient_identifiers (
      tenant_id, patient_id, system, value, identifier_type,
      assigner, is_primary, verification_status
    ) values (
      p_tenant_id, p_patient_id,
      'https://fhir.kemkes.go.id/id/patient-ihs-number',
      p_ihs_number, 'IHS', 'SATUSEHAT MPI', false, 'verified'
    );
  end if;

  insert into public.audit_logs (
    tenant_id, actor_user_id, action, entity_type, entity_id, outcome, metadata
  ) values (
    p_tenant_id, p_actor_user_id,
    'satusehat.patient_mpi_match_confirmed',
    'patient', p_patient_id::text, 'success',
    jsonb_build_object(
      'environment', 'sandbox',
      'event', 'ihs_linked',
      'connection_id', p_connection_id,
      'confirmation_method', 'fresh_mpi_lookup_and_explicit_user_confirmation',
      'ihs_system', 'https://fhir.kemkes.go.id/id/patient-ihs-number'
    )
  );

  return jsonb_build_object(
    'success', true,
    'outcome', 'linked',
    'patient_id', p_patient_id,
    'verification_status', 'verified'
  );
end;
$$;

revoke all on function public.confirm_satusehat_patient_ihs(uuid, uuid, uuid, uuid, text, uuid) from public, anon, authenticated;
grant execute on function public.confirm_satusehat_patient_ihs(uuid, uuid, uuid, uuid, text, uuid) to service_role;
