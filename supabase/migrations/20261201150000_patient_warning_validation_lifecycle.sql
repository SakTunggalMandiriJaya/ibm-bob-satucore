-- SATUCORE Patient validation lifecycle correction.
-- Preserves deployed function bodies and all existing authorization, locking,
-- identity, NIK/MRN, lineage, insert and audit behavior. Only warning evidence gates extend.
begin;
alter table public.patient_drafts drop constraint if exists patient_drafts_status_check;
alter table public.patient_drafts add constraint patient_drafts_status_check
  check (status = any (array['draft'::text, 'validated'::text, 'warning'::text, 'stale'::text]));

do $migration$
declare v_definition text; v_old text; v_new text;
begin
  select pg_get_functiondef('public.guard_patient_draft()'::regprocedure) into v_definition;
  v_old := $old$if new.status = 'validated' then$old$;
  v_new := $new$if new.status in ('validated', 'warning') then$new$;
  if position(v_old in v_definition) = 0 then raise exception 'guard_patient_draft: status gate mismatch; abort'; end if;
  v_definition := replace(v_definition, v_old, v_new);

  v_old := $old$and r.outcome = 'passed'
      and r.payload_hash = new.payload_hash$old$;
  v_new := $new$and r.outcome = case when new.status = 'warning' then 'warning' else 'passed' end
      and (new.status <> 'warning' or (
        jsonb_typeof(r.issues) = 'array'
        and not exists (select 1 from jsonb_array_elements(r.issues) i where i->>'severity' = 'error')
        and exists (select 1 from jsonb_array_elements(r.issues) i where i->>'severity' = 'warning')
      ))
      and r.payload_hash = new.payload_hash$new$;
  if position(v_old in v_definition) = 0 then raise exception 'guard_patient_draft: report predicate mismatch; abort'; end if;
  v_definition := replace(v_definition, v_old, v_new);

  v_old := $old$Only validated drafts may reference validation evidence$old$;
  v_new := $new$Only validated or warning drafts may reference validation evidence$new$;
  if position(v_old in v_definition) = 0 then raise exception 'guard_patient_draft: evidence message mismatch; abort'; end if;
  v_definition := replace(v_definition, v_old, v_new);
  execute v_definition;

  select pg_get_functiondef('public.create_patient_from_validated_import(uuid,uuid,uuid,uuid,uuid,jsonb,jsonb,jsonb,text)'::regprocedure) into v_definition;
  v_old := $old$and import_row_id=p_import_row_id and outcome='passed';$old$;
  v_new := $new$and import_row_id=p_import_row_id and outcome in ('passed','warning');$new$;
  if position(v_old in v_definition) = 0 then raise exception 'create_patient_from_validated_import: report selector mismatch; abort'; end if;
  v_definition := replace(v_definition, v_old, v_new);

  v_old := $old$  if not found then raise exception 'A matching passing Patient validation report is required'; end if;$old$;
  v_new := $new$  if not found then raise exception 'A matching current Patient validation report is required'; end if;$new$;
  if position(v_old in v_definition) = 0 then raise exception 'create_patient_from_validated_import: report guard mismatch; abort'; end if;
  v_definition := replace(v_definition, v_old, v_new);

  v_old := $old$  if exists(select 1 from public.patient_source_links where tenant_id=p_tenant_id and import_row_id=p_import_row_id) then$old$;
  v_new := $new$  if jsonb_typeof(v_report.issues) is distinct from 'array'
     or p_issues is distinct from v_report.issues
     or (v_report.outcome = 'passed' and jsonb_array_length(v_report.issues) <> 0)
     or (v_report.outcome = 'warning' and (
       jsonb_array_length(v_report.issues) = 0
       or exists(select 1 from jsonb_array_elements(v_report.issues) i where i->>'severity'='error')
       or not exists(select 1 from jsonb_array_elements(v_report.issues) i where i->>'severity'='warning')
     )) then
    raise exception 'Patient validation report issues or outcome are inconsistent';
  end if;

  if exists(select 1 from public.patient_source_links where tenant_id=p_tenant_id and import_row_id=p_import_row_id) then$new$;
  if position(v_old in v_definition) = 0 then raise exception 'create_patient_from_validated_import: report validation insertion point mismatch; abort'; end if;
  v_definition := replace(v_definition, v_old, v_new);
  execute v_definition;
end
$migration$;
commit;
