-- Automatic SATUSEHAT MPI reconciliation. This is additive; the existing
-- explicit-human-confirmation RPC remains unchanged.
create or replace function public.auto_link_satusehat_patient_ihs(
  p_tenant_id uuid,
  p_patient_id uuid,
  p_organization_id uuid,
  p_connection_id uuid,
  p_ihs_number text,
  p_actor_user_id uuid,
  p_selected_patient_reference text,
  p_candidate_results jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_patient public.patients%rowtype;
  v_existing public.patient_identifiers%rowtype;
begin
  if p_ihs_number is null or p_ihs_number !~ '^[A-Za-z0-9]{1,64}$'
     or p_selected_patient_reference is null
     or p_selected_patient_reference !~ '^Patient/[A-Za-z0-9.-]{1,128}$'
     or jsonb_typeof(coalesce(p_candidate_results, '{}'::jsonb)) <> 'object' then
    raise exception 'Invalid automatic MPI reconciliation evidence';
  end if;

  if not exists (
    select 1 from public.tenant_members tm
    where tm.tenant_id = p_tenant_id and tm.user_id = p_actor_user_id
      and tm.status = 'active'
      and tm.role = any (array['tenant_admin','clinic_admin','data_manager','clinician','reviewer']::text[])
  ) then
    raise exception 'Active authorized tenant membership required';
  end if;

  if p_candidate_results->>'decision' <> 'auto_selected'
     or p_candidate_results->>'reason' <> 'single_unique_ihs_on_fully_matching_active_record'
     or not (coalesce(p_candidate_results->'patient_references', '[]'::jsonb) ? p_selected_patient_reference) then
    raise exception 'Automatic MPI decision evidence is incomplete or inconsistent';
  end if;

  -- Serialize links for the same tenant/IHS to prevent concurrent duplicate inserts.
  perform pg_advisory_xact_lock(hashtextextended(p_tenant_id::text || ':' || p_ihs_number, 0));

  select p.* into v_patient from public.patients p
  where p.id = p_patient_id and p.tenant_id = p_tenant_id
    and p.organization_id = p_organization_id and p.active = true
  for update;
  if not found then raise exception 'Active Patient not found in tenant and Organization'; end if;

  if not exists (
    select 1 from public.satusehat_connections c
    where c.id = p_connection_id and c.tenant_id = p_tenant_id
      and c.organization_id = p_organization_id
      and c.environment = 'sandbox' and c.connection_status = 'tested'
  ) then raise exception 'Tested Sandbox connection required'; end if;

  select pi.* into v_existing from public.patient_identifiers pi
  where pi.tenant_id = p_tenant_id
    and pi.system in ('https://fhir.kemkes.go.id/id/ihs-number', 'https://fhir.kemkes.go.id/id/patient-ihs-number')
    and pi.value = p_ihs_number
  for update;

  if found and v_existing.patient_id <> p_patient_id then
    raise exception 'IHS Number is already linked to another local Patient';
  elsif found then
    update public.patient_identifiers
      set verification_status = 'verified', assigner = 'SATUSEHAT MPI'
    where id = v_existing.id and tenant_id = p_tenant_id and patient_id = p_patient_id;
  else
    insert into public.patient_identifiers (
      tenant_id, patient_id, system, value, identifier_type,
      assigner, is_primary, verification_status
    ) values (
      p_tenant_id, p_patient_id,
      'https://fhir.kemkes.go.id/id/ihs-number',
      p_ihs_number, 'IHS', 'SATUSEHAT MPI', false, 'verified'
    );
  end if;

  insert into public.patient_identity_matches (
    tenant_id, patient_id, matching_service, request_reference,
    match_status, matched_ihs_number, candidate_results
  ) values (
    p_tenant_id, p_patient_id, 'satusehat_mpi_auto_reconcile',
    p_selected_patient_reference, 'matched', p_ihs_number,
    jsonb_build_object(
      'decision', 'auto_selected',
      'reason', 'single_unique_ihs_on_fully_matching_active_record',
      'evidence', p_candidate_results
    )
  );

  insert into public.audit_logs (
    tenant_id, actor_user_id, action, entity_type, entity_id, outcome, metadata
  ) values (
    p_tenant_id, p_actor_user_id, 'satusehat.patient_mpi_match_confirmed',
    'patient', p_patient_id::text, 'success',
    jsonb_build_object(
      'environment', 'sandbox',
      'event', 'ihs_auto_linked',
      'connection_id', p_connection_id,
      'confirmation_method', 'deterministic_mpi_reconciliation',
      'selected_patient_reference', p_selected_patient_reference,
      'match_count', p_candidate_results->'match_count',
      'ihs_system', 'https://fhir.kemkes.go.id/id/ihs-number'
    )
  );

  return jsonb_build_object(
    'success', true, 'outcome', 'linked', 'patient_id', p_patient_id,
    'verification_status', 'verified', 'confirmation_method', 'automatic'
  );
end;
$$;

revoke all on function public.auto_link_satusehat_patient_ihs(uuid, uuid, uuid, uuid, text, uuid, text, jsonb) from public, anon, authenticated;
grant execute on function public.auto_link_satusehat_patient_ihs(uuid, uuid, uuid, uuid, text, uuid, text, jsonb) to service_role;
