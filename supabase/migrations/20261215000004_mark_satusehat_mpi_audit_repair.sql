-- Atomically merge MPI audit-repair metadata into the exact evidence row.
-- This RPC is called only by the SATUCORE service-role Edge Function.

begin;

create or replace function public.mark_satusehat_mpi_audit_repair(
  p_evidence_id uuid,
  p_tenant_id uuid,
  p_repair_reason text
)
returns table(updated_id uuid)
language plpgsql
security invoker
set search_path = ''
as $function$
begin
  if p_repair_reason is null or p_repair_reason not in (
    'human_mpi_match_confirmed_audit_insert_failed_reconcile',
    'human_mpi_match_confirmed_audit_insert_failed'
  ) then
    raise exception 'Unsupported MPI audit-repair reason'
      using errcode = '22023';
  end if;

  return query
  with updated as (
    update public.patient_identity_matches as pim
       set candidate_results = pim.candidate_results ||
         pg_catalog.jsonb_build_object(
           'audit_repair_required', true,
           'audit_repair_reason', p_repair_reason
         )
     where pim.id = p_evidence_id
       and pim.tenant_id = p_tenant_id
       and pim.matching_service = 'satusehat_mpi'
       and pg_catalog.jsonb_typeof(pim.candidate_results) = 'object'
    returning pim.id
  )
  select updated.id from updated;
end;
$function$;

revoke all on function public.mark_satusehat_mpi_audit_repair(uuid, uuid, text)
  from public, anon, authenticated;
grant execute on function public.mark_satusehat_mpi_audit_repair(uuid, uuid, text)
  to service_role;

comment on function public.mark_satusehat_mpi_audit_repair(uuid, uuid, text) is
  'Atomically merges an allowlisted SATUSEHAT MPI audit-repair marker into one tenant-scoped evidence row; callable only by service_role.';

commit;

-- Rollback (after Edge Function callers are reverted/stopped):
-- revoke all on function public.mark_satusehat_mpi_audit_repair(uuid, uuid, text)
--   from service_role;
-- drop function public.mark_satusehat_mpi_audit_repair(uuid, uuid, text);
