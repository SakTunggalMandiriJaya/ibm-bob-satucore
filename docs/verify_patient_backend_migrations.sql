-- Read-only verification queries. Run after the three Patient backend migrations.
-- Do not run this file as a migration.

-- 1) Authenticated users should read but not write the transaction ledger.
select
  has_table_privilege('anon','public.integration_transactions','SELECT') as anon_select,
  has_table_privilege('authenticated','public.integration_transactions','SELECT') as authenticated_select,
  has_table_privilege('authenticated','public.integration_transactions','INSERT') as authenticated_insert,
  has_table_privilege('authenticated','public.integration_transactions','UPDATE') as authenticated_update,
  has_table_privilege('authenticated','public.integration_transactions','DELETE') as authenticated_delete,
  has_table_privilege('service_role','public.integration_transactions','INSERT') as service_role_insert,
  has_table_privilege('service_role','public.integration_transactions','UPDATE') as service_role_update;

-- 2) Tenant-scoped read policy must remain in place.
select policyname, cmd, qual
from pg_policies
where schemaname='public'
  and tablename='integration_transactions'
  and policyname='tenant_member_read';

-- 3) Processed-row counters must match source rows in processed state.
select count(*) as import_counter_mismatches
from public.data_imports di
where di.processed_rows is distinct from (
  select count(*)::integer
  from public.import_rows ir
  where ir.tenant_id=di.tenant_id
    and ir.import_id=di.id
    and ir.processing_status='processed'
);

-- 4) Approved/submitted Patient FHIR must match canonical source-NIK lineage.
-- Existing draft resources are not rewritten by the migration; regenerate them
-- through the application before approval. This check protects SEND-eligible rows.
select count(*) as patient_nik_lineage_mismatches
from public.fhir_resources fr
join public.patients p
  on p.id=fr.patient_id
 and p.tenant_id=fr.tenant_id
where fr.resource_type='Patient'
  and fr.status in ('approved','submitted')
  and (
    (
      exists (
        select 1
        from jsonb_array_elements(case when jsonb_typeof(p.source_identifiers)='array' then p.source_identifiers else '[]'::jsonb end) si
        where si->>'system'='urn:satucore:source-nik'
      )
      and not exists (
        select 1
        from jsonb_array_elements(case when jsonb_typeof(fr.payload->'identifier')='array' then fr.payload->'identifier' else '[]'::jsonb end) fi
        where fi->>'system'='https://fhir.kemkes.go.id/id/nik'
          and fi->>'use'='official'
          and exists (
            select 1
            from jsonb_array_elements(case when jsonb_typeof(p.source_identifiers)='array' then p.source_identifiers else '[]'::jsonb end) si
            where si->>'system'='urn:satucore:source-nik'
              and nullif(btrim(si->>'value'),'')=nullif(btrim(fi->>'value'),'')
          )
      )
    )
    or (
      not exists (
        select 1
        from jsonb_array_elements(case when jsonb_typeof(p.source_identifiers)='array' then p.source_identifiers else '[]'::jsonb end) si
        where si->>'system'='urn:satucore:source-nik'
      )
      and exists (
        select 1
        from jsonb_array_elements(case when jsonb_typeof(fr.payload->'identifier')='array' then fr.payload->'identifier' else '[]'::jsonb end) fi
        where fi->>'system'='https://fhir.kemkes.go.id/id/nik'
      )
    )
  );

-- 5) Patient SEND ledger and approval counts (expected to remain zero until
-- a human-approved Sandbox submission is performed).
select
  (select count(*) from public.fhir_resources where resource_type='Patient' and status='approved') as approved_patient_resources,
  (select count(*) from public.submission_approvals where decision='approved') as approved_submission_approvals,
  (select count(*) from public.integration_transactions where transaction_type='patient_create') as patient_create_transactions;
