-- Correct only the corrupted unmapped-target sentinel in the Patient approval guard.
-- Preserve the existing validation, locking, tenant, lineage and audit behaviour.
do $migration$
declare
  v_definition text;
  v_bad_count integer;
begin
  select pg_get_functiondef('public.create_patient_from_validated_import'::regproc)
    into v_definition;

  v_bad_count := (
    length(v_definition) - length(replace(v_definition, '''ΓÇö''', ''))
  ) / length('''ΓÇö''');

  if v_bad_count <> 2 then
    raise exception 'Expected exactly 2 corrupted unmapped-target literals; found %', v_bad_count;
  end if;

  v_definition := replace(v_definition, '''ΓÇö''', 'chr(8212)');
  execute v_definition;
end
$migration$;
