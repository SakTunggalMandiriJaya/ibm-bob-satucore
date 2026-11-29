-- Require trusted, payload-bound SATUSEHAT Patient profile validation evidence before SEND.
-- The existing local Patient validator remains explicitly partial and cannot satisfy this gate.

begin;

alter table public.validation_results
  add column if not exists payload_hash text,
  add column if not exists profile_urls text[];

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.validation_results'::regclass
      and conname = 'validation_results_payload_hash_format'
  ) then
    alter table public.validation_results
      add constraint validation_results_payload_hash_format
      check (payload_hash is null or payload_hash ~ '^[0-9a-f]{64}$');
  end if;

  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.validation_results'::regclass
      and conname = 'validation_results_satusehat_profile_evidence'
  ) then
    alter table public.validation_results
      add constraint validation_results_satusehat_profile_evidence
      check (
        validator <> 'satusehat-patient-profile'
        or (
          payload_hash is not null
          and payload_hash ~ '^[0-9a-f]{64}          and profile_urls is not null
          and cardinality(profile_urls) > 0
          and validator_version is not null
          and btrim(validator_version) <> ''
          and conformance_scope = 'fhir_r4; satusehat_patient_profile'
          and jsonb_typeof(issues) = 'array'
          and (outcome <> 'passed' or jsonb_array_length(issues) = 0)
        )
      );
  end if;
end;
$$;

-- Authenticated application users may create local validation evidence, but
-- cannot forge, modify, or delete the trusted SATUSEHAT profile validator record.
-- Backend service-role writes remain subject to the Edge Function's controlled code.
drop policy if exists validation_results_block_client_satusehat_profile_write
  on public.validation_results;

create policy validation_results_block_client_satusehat_profile_write
  on public.validation_results
  as restrictive
  for all
  to authenticated
  using (validator <> 'satusehat-patient-profile')
  with check (validator <> 'satusehat-patient-profile');

comment on column public.validation_results.payload_hash is
  'SHA-256 of the exact FHIR payload evaluated by a validator; required for trusted SATUSEHAT Patient profile evidence.';
comment on column public.validation_results.profile_urls is
  'Exact FHIR profile URL set evaluated by a validator; required for trusted SATUSEHAT Patient profile evidence.';

commit;

          and profile_urls is not null
          and cardinality(profile_urls) > 0
          and validator_version is not null
          and btrim(validator_version) <> ''
          and conformance_scope = 'fhir_r4; satusehat_patient_profile'
          and (outcome <> 'passed' or jsonb_array_length(issues) = 0)
        )
      );
  end if;
end;
$$;

-- Authenticated application users may create local validation evidence, but
-- cannot forge, modify, or delete the trusted SATUSEHAT profile validator record.
-- Backend service-role writes remain subject to the Edge Function's controlled code.
drop policy if exists validation_results_block_client_satusehat_profile_write
  on public.validation_results;

create policy validation_results_block_client_satusehat_profile_write
  on public.validation_results
  as restrictive
  for all
  to authenticated
  using (validator <> 'satusehat-patient-profile')
  with check (validator <> 'satusehat-patient-profile');

comment on column public.validation_results.payload_hash is
  'SHA-256 of the exact FHIR payload evaluated by a validator; required for trusted SATUSEHAT Patient profile evidence.';
comment on column public.validation_results.profile_urls is
  'Exact FHIR profile URL set evaluated by a validator; required for trusted SATUSEHAT Patient profile evidence.';

commit;
