-- Downgrade IHS verification for records imported with synthetic placeholder NIKs.
-- Preserve the IHS value and all source lineage. No patient or identifier rows are deleted.
-- The MPI match is not sufficient to establish identity when the source NIK is a known placeholder.

with affected as (
  update public.patient_identifiers ihs
  set verification_status = 'unverified'
  from public.patient_source_links ps
  join public.data_imports di
    on di.id = ps.import_id
   and di.tenant_id = ps.tenant_id
  join public.patient_identifiers nik
    on nik.patient_id = ps.patient_id
   and nik.tenant_id = ps.tenant_id
   and nik.system = 'urn:satucore:source-nik'
  where ihs.patient_id = ps.patient_id
    and ihs.tenant_id = ps.tenant_id
    and ihs.system = 'https://fhir.kemkes.go.id/id/patient-ihs-number'
    and ihs.identifier_type = 'IHS'
    and ihs.verification_status = 'verified'
    and di.original_filename = 'satucore_synthetic_patients_indonesian_names.csv'
    and nik.value ~ '^0{15}[0-9]$'
  returning ihs.tenant_id, ihs.patient_id
)
insert into public.audit_logs (
  tenant_id, actor_user_id, action, entity_type, entity_id, outcome, metadata
)
select distinct
  affected.tenant_id,
  null::uuid,
  'satusehat.patient_ihs_verification_downgraded',
  'patient',
  affected.patient_id::text,
  'success',
  jsonb_build_object(
    'event', 'ihs_verification_downgraded',
    'reason', 'synthetic_placeholder_nik',
    'source_file', 'satucore_synthetic_patients_indonesian_names.csv',
    'verification_status', 'unverified'
  )
from affected;
