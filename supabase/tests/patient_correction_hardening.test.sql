-- Catalog/security regression checks for patient correction hardening.
-- Run only after applying the corrective migration to a disposable/local database:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/tests/patient_correction_hardening.test.sql
-- These checks do not replace fixture-driven authenticated workflow tests.

begin;

do $test$
declare
  v_public_fn oid;
  v_private_fn oid;
  v_trigger_fn oid;
  v_def text;
begin
  select p.oid into v_public_fn
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public'
    and p.proname = 'apply_approved_patient_name_correction'
    and pg_get_function_identity_arguments(p.oid) = 'p_request_id uuid';

  if v_public_fn is null then
    raise exception 'FAIL: public correction application RPC is missing';
  end if;

  if (select prosecdef from pg_proc where oid = v_public_fn) then
    raise exception 'FAIL: public RPC must remain SECURITY INVOKER';
  end if;

  if not (select coalesce(proconfig, array[]::text[]) @> array['search_path=""'] from pg_proc where oid = v_public_fn) then
    raise exception 'FAIL: public RPC must pin an empty search_path';
  end if;

  if has_function_privilege('anon', v_public_fn, 'EXECUTE') then
    raise exception 'FAIL: anon must not execute public correction RPC';
  end if;

  if not has_function_privilege('authenticated', v_public_fn, 'EXECUTE') then
    raise exception 'FAIL: authenticated must execute public correction RPC';
  end if;

  select p.oid into v_private_fn
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'private'
    and p.proname = 'apply_approved_patient_name_correction_internal'
    and pg_get_function_identity_arguments(p.oid) = 'p_request_id uuid';

  if v_private_fn is null then
    raise exception 'FAIL: private correction implementation is missing';
  end if;

  if not (select prosecdef from pg_proc where oid = v_private_fn) then
    raise exception 'FAIL: private implementation must be SECURITY DEFINER';
  end if;

  if not (select coalesce(proconfig, array[]::text[]) @> array['search_path=""'] from pg_proc where oid = v_private_fn) then
    raise exception 'FAIL: private implementation must pin an empty search_path';
  end if;

  if pg_get_userbyid((select proowner from pg_proc where oid = v_private_fn)) <> 'postgres' then
    raise exception 'FAIL: private implementation owner must be postgres';
  end if;

  if has_function_privilege('anon', v_private_fn, 'EXECUTE') then
    raise exception 'FAIL: anon must not execute private correction implementation';
  end if;

  if not has_function_privilege('authenticated', v_private_fn, 'EXECUTE') then
    raise exception 'FAIL: authenticated must execute private implementation through invoker wrapper';
  end if;

  if has_schema_privilege('anon', 'private', 'USAGE') then
    raise exception 'FAIL: anon must not have private schema usage';
  end if;

  if not has_schema_privilege('authenticated', 'private', 'USAGE') then
    raise exception 'FAIL: authenticated must have private schema usage for wrapper delegation';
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
    or position('Approved correction requests may only record a valid application result' in v_def) = 0
    or position('New correction requests must start pending and unreviewed' in v_def) = 0 then
    raise exception 'FAIL: correction trigger state/evidence invariants are incomplete';
  end if;

  raise notice 'PASS: patient correction hardening catalog/security checks';
end;
$test$;

rollback;
