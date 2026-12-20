-- Dedicated protected ledger for existing SATUSEHAT Patient -> facility MRN linkage.
-- Source-controlled migration only. Not applied to the live project.

create table if not exists public.patient_mrn_linkage_operations (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  patient_id uuid not null references public.patients(id) on delete restrict,
  organization_id uuid not null references public.organizations(id) on delete restrict,
  connection_id uuid not null references public.satusehat_connections(id) on delete restrict,
  target_ihs_number text not null check (target_ihs_number ~ '^[A-Za-z0-9]{1,64}$'),
  local_mrn text not null check (length(btrim(local_mrn)) > 0),
  idempotency_key text not null,
  status text not null default 'prepared'
    check (status in ('prepared','approved','sending','sent','verified','already_linked','blocked','failed','reconciliation_required')),
  existing_identifiers jsonb not null,
  proposed_identifiers jsonb not null,
  source_version_id text,
  source_last_updated timestamptz,
  source_etag text,
  payload_hash text not null check (payload_hash ~ '^[a-f0-9]{64}$'),
  created_by uuid not null references auth.users(id) on delete restrict,
  approved_by uuid references auth.users(id) on delete restrict,
  approved_at timestamptz,
  send_claimed_at timestamptz,
  sent_at timestamptz,
  verified_at timestamptz,
  request_body jsonb,
  response_status integer,
  response_body jsonb,
  verification_body jsonb,
  error_category text,
  error_message_sanitized text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint patient_mrn_linkage_idempotency_unique unique (tenant_id, idempotency_key)
);

create index if not exists patient_mrn_linkage_patient_idx
  on public.patient_mrn_linkage_operations (tenant_id, patient_id, created_at desc);
create index if not exists patient_mrn_linkage_status_idx
  on public.patient_mrn_linkage_operations (tenant_id, status, created_at desc);

alter table public.patient_mrn_linkage_operations enable row level security;
revoke all on table public.patient_mrn_linkage_operations from public, anon, authenticated;
grant all on table public.patient_mrn_linkage_operations to service_role;

comment on table public.patient_mrn_linkage_operations is
  'Server-only human approval and transaction ledger for linking a facility MRN to an existing SATUSEHAT Patient. Contains sensitive identifier snapshots and provider responses.';
