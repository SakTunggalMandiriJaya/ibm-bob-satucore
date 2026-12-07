-- Enforce consistency between the canonical source NIK and the SATUSEHAT
-- Patient.identifier written to fhir_resources. This is an insert/update guard;
-- it does not rewrite existing draft resources.
begin;

create or replace function private.guard_patient_fhir_nik_identifier()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_source_identifiers jsonb;
  v_source_nik_count integer := 0;
  v_source_nik text;
  v_fhir_nik_count integer := 0;
  v_fhir_nik_match_count integer := 0;
begin
  if new.resource_type is distinct from 'Patient' then
    return new;
  end if;

  select p.source_identifiers
    into v_source_identifiers
  from public.patients p
  where p.id = new.patient_id
    and p.tenant_id = new.tenant_id
  for share;

  if not found then
    raise exception 'Patient FHIR resource must reference a Patient in the same tenant';
  end if;

  if jsonb_typeof(coalesce(v_source_identifiers, '[]'::jsonb)) is distinct from 'array' then
    raise exception 'Canonical Patient source_identifiers must be an array';
  end if;

  select count(*)
    into v_source_nik_count
  from jsonb_array_elements(coalesce(v_source_identifiers, '[]'::jsonb)) identifier(value)
  where identifier.value->>'system' = 'urn:satucore:source-nik';

  if v_source_nik_count > 1 then
    raise exception 'Canonical Patient contains multiple source NIK identifiers';
  end if;

  if v_source_nik_count = 1 then
    select nullif(btrim(identifier.value->>'value'), '')
      into v_source_nik
    from jsonb_array_elements(coalesce(v_source_identifiers, '[]'::jsonb)) identifier(value)
    where identifier.value->>'system' = 'urn:satucore:source-nik'
    limit 1;

    if v_source_nik is null or v_source_nik !~ '^[0-9]{16}$' then
      raise exception 'Canonical source NIK must contain exactly 16 digits';
    end if;
  end if;

  select count(*)
    into v_fhir_nik_count
  from jsonb_array_elements(coalesce(new.payload->'identifier', '[]'::jsonb)) identifier(value)
  where identifier.value->>'system' = 'https://fhir.kemkes.go.id/id/nik';

  if v_source_nik_count = 1 then
    select count(*)
      into v_fhir_nik_match_count
    from jsonb_array_elements(coalesce(new.payload->'identifier', '[]'::jsonb)) identifier(value)
    where identifier.value->>'system' = 'https://fhir.kemkes.go.id/id/nik'
      and identifier.value->>'use' = 'official'
      and nullif(btrim(identifier.value->>'value'), '') = v_source_nik;

    if v_fhir_nik_count <> 1 or v_fhir_nik_match_count <> 1 then
      raise exception 'FHIR Patient must contain exactly one official SATUSEHAT NIK matching the canonical source NIK';
    end if;
  elsif v_fhir_nik_count <> 0 then
    raise exception 'FHIR Patient cannot contain a SATUSEHAT NIK without an approved canonical source NIK';
  end if;

  return new;
end;
$function$;

revoke all on function private.guard_patient_fhir_nik_identifier() from public, anon, authenticated;

drop trigger if exists satucore_guard_patient_fhir_nik_identifier on public.fhir_resources;

create trigger satucore_guard_patient_fhir_nik_identifier
before insert or update of tenant_id, patient_id, resource_type, payload
on public.fhir_resources
for each row
execute function private.guard_patient_fhir_nik_identifier();

commit;
