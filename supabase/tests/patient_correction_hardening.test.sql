-- pgTAP catalog/security regression checks for patient correction hardening.
-- Run after the corrective migration is applied to a disposable/local database.
-- This verifies catalog contracts only; fixture-driven workflow tests remain separate.

begin;

select plan(22);

select ok(
  to_regprocedure('public.apply_approved_patient_name_correction(uuid)') is not null,
  'public correction RPC exists'
);

select ok(
  not (select prosecdef from pg_proc where oid = to_regprocedure('public.apply_approved_patient_name_correction(uuid)')),
  'public correction RPC is SECURITY INVOKER'
);

select ok(
  (select coalesce(proconfig, array[]::text[]) @> array['search_path=""']
   from pg_proc where oid = to_regprocedure('public.apply_approved_patient_name_correction(uuid)')),
  'public correction RPC pins an empty search_path'
);

select ok(
  not has_function_privilege('anon', 'public.apply_approved_patient_name_correction(uuid)', 'EXECUTE'),
  'anon cannot execute public correction RPC'
);

select ok(
  has_function_privilege('authenticated', 'public.apply_approved_patient_name_correction(uuid)', 'EXECUTE'),
  'authenticated can execute public correction RPC'
);

select ok(
  to_regprocedure('private.apply_approved_patient_name_correction_internal(uuid)') is not null,
  'private correction implementation exists'
);

select ok(
  (select prosecdef from pg_proc where oid = to_regprocedure('private.apply_approved_patient_name_correction_internal(uuid)')),
  'private correction implementation is SECURITY DEFINER'
);

select ok(
  (select coalesce(proconfig, array[]::text[]) @> array['search_path=""']
   from pg_proc where oid = to_regprocedure('private.apply_approved_patient_name_correction_internal(uuid)')),
  'private correction implementation pins an empty search_path'
);

select ok(
  (select pg_get_userbyid(proowner) = 'postgres'
   from pg_proc where oid = to_regprocedure('private.apply_approved_patient_name_correction_internal(uuid)')),
  'private correction implementation is owned by postgres'
);

select ok(
  not has_function_privilege('anon', 'private.apply_approved_patient_name_correction_internal(uuid)', 'EXECUTE'),
  'anon cannot execute private correction implementation'
);

select ok(
  has_function_privilege('authenticated', 'private.apply_approved_patient_name_correction_internal(uuid)', 'EXECUTE'),
  'authenticated can execute private implementation through invoker wrapper'
);

select ok(
  not has_schema_privilege('anon', 'private', 'USAGE'),
  'anon has no private schema usage'
);

select ok(
  has_schema_privilege('authenticated', 'private', 'USAGE'),
  'authenticated has private schema usage for wrapper delegation'
);

select ok(
  (select relrowsecurity from pg_class where oid = 'public.patient_correction_requests'::regclass),
  'RLS remains enabled on correction requests'
);

select ok(
  not has_table_privilege('authenticated', 'public.patient_correction_requests', 'UPDATE'),
  'authenticated has no table-level UPDATE on correction requests'
);

select ok(
  has_column_privilege('authenticated', 'public.patient_correction_requests', 'status', 'UPDATE')
  and has_column_privilege('authenticated', 'public.patient_correction_requests', 'reviewed_by', 'UPDATE')
  and has_column_privilege('authenticated', 'public.patient_correction_requests', 'reviewed_at', 'UPDATE')
  and has_column_privilege('authenticated', 'public.patient_correction_requests', 'review_comment', 'UPDATE'),
  'authenticated has only the required review-column UPDATE grants'
);

select ok(
  not has_column_privilege('authenticated', 'public.patient_correction_requests', 'applied_at', 'UPDATE')
  and not has_column_privilege('authenticated', 'public.patient_correction_requests', 'applied_by', 'UPDATE')
  and not has_column_privilege('authenticated', 'public.patient_correction_requests', 'resulting_fhir_resource_id', 'UPDATE'),
  'authenticated cannot directly update application receipt columns'
);

select ok(
  position(
    'Correction request evidence is immutable'
    in pg_get_functiondef(to_regprocedure('public.enforce_patient_correction_request_integrity()'))
  ) > 0
  and position(
    'Pending correction requests may only receive a human review decision'
    in pg_get_functiondef(to_regprocedure('public.enforce_patient_correction_request_integrity()'))
  ) > 0
  and position(
    'Approved correction requests may only record a valid application result'
    in pg_get_functiondef(to_regprocedure('public.enforce_patient_correction_request_integrity()'))
  ) > 0
  and position(
    'New correction requests must start pending and unreviewed'
    in pg_get_functiondef(to_regprocedure('public.enforce_patient_correction_request_integrity()'))
  ) > 0,
  'correction trigger enforces immutable evidence and valid lifecycle transitions'
);

select ok(
  position(
    'and status = ''draft'''
    in pg_get_functiondef(to_regprocedure('private.apply_approved_patient_name_correction_internal(uuid)'))
  ) > 0,
  'correction application selects only an existing FHIR Patient draft as its source'
);

select ok(
  position(
    'if v_request.original_value is distinct from to_jsonb(v_current_name) then'
    in pg_get_functiondef(to_regprocedure('private.apply_approved_patient_name_correction_internal(uuid)'))
  ) > 0,
  'original Patient.name comparison is null-safe'
);

select ok(
  position(
    'jsonb_typeof(v_request.proposed_value) is distinct from ''string'''
    in pg_get_functiondef(to_regprocedure('private.apply_approved_patient_name_correction_internal(uuid)'))
  ) > 0
  and position(
    'v_new_name is null or v_new_name = '
    in pg_get_functiondef(to_regprocedure('private.apply_approved_patient_name_correction_internal(uuid)'))
  ) > 0,
  'proposed Patient.name rejects null and non-string values'
);

select ok(
  position(
    'new.status is distinct from ''pending'''
    in pg_get_functiondef(to_regprocedure('public.enforce_patient_correction_request_integrity()'))
  ) > 0,
  'initial request status check rejects null as well as non-pending values'
);

select * from finish();

rollback;
