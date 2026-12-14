-- Read-only catalog regression checks for patient correction hardening.
-- Run after the corrective migration is applied to a disposable/local database:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/tests/patient_correction_hardening.test.sql
-- These checks validate database security contracts. End-to-end behavior still requires
-- synthetic tenant/user/Patient fixtures and authenticated API tests.

begin;

do $test$
declare
  v_fn oid;
  v_trigger_fn oid;
  v_def text;
begin
  select p.oid into v_fn
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public'
    and p.proname = 'apply_approved_patient_name_correction'
    and pg_get_function_identity_arguments(p.oid) = 'p_request_id uuid';

  if v_fn is null then
    raise exception 'FAIL: correction application RPC is missing';
  end if;

  if not (select prosecdef from pg_proc where oid = v_fn) then
    raise exception 'FAIL: correction application RPC must be SECURITY DEFINER';
  end if;

  if not (select coalesce(proconfig, array[]::text[]) @> array['search_path=""'] from pg_proc where oid = v_fn) then
    raise exception 'FAIL: correction application RPC must pin an empty search_path';
  end if;

  if has_function_privilege('anon', v_fn, 'EXECUTE') then
    raise exception 'FAIL: anon must not execute correction application RPC';
  end if;

  if not has_function_privilege('authenticated', v_fn, 'EXECUTE') then
    raise exception 'FAIL: authenticated must execute correction application RPC';
  end if;

  if has_table_privilege('authenticated', 'public.patient_correction_requests', 'UPDATE') then
    raise exception 'FAIL: authenticated must not retain table-level UPDATE';
  end if;

  if not has_column_privilege('authenticated', 'public.patient_correction_requests', 'status', 'UPDATE')
    or not has_column_privilege('authenticated', 'public.patient_correction_requests', 'reviewed_by', 'UPDATE')
    or not has_column_privilege('authenticated', 'public.patient_correction_requests', 'reviewed_at', 'UPDATE')
    or not has_column_privilege('authenticated', 'public.patient_correction_requests', 'review_comment', 'UPDATE') then
    raise exception 'FAIL: authenticated review-column UPDATE grants are incomplete';
  end if;

  if has_column_privilege('authenticated', 'public.patient_correction_requests', 'applied_at', 'UPDATE')
    or has_column_privilege('authenticated', 'public.patient_correction_requests', 'applied_by', 'UPDATE')
    or has_column_privilege('authenticated', 'public.patient_correction_requests', 'resulting_fhir_resource_id', 'UPDATE') then
    raise exception 'FAIL: authenticated must not directly update application receipt columns';
  end if;

  select p.oid into v_trigger_fn
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public'
    and p.proname = 'enforce_patient_correction_request_integrity';

  if v_trigger_fn is null then
    raise exception 'FAIL: correction integrity trigger function is missing';
  end if;

  v_def := pg_get_functiondef(v_trigger_fn);

  if position('Correction request evidence is immutable' in v_def) = 0
    or position('Pending correction requests may only receive a human review decision' in v_def) = 0
    or position('Approved correction requests may only record a valid application result' in v_def) = 0 then
    raise exception 'FAIL: correction trigger state/evidence invariants are incomplete';
  end if;

  raise notice 'PASS: patient correction hardening catalog/security checks';
end;
$test$;

rollback;
