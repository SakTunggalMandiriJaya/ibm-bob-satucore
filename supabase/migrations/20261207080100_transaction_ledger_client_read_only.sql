-- Keep the integration transaction ledger server-managed.
-- The application reads this table through tenant-scoped RLS; the Patient
-- submission Edge Function writes through its server-only service-role client.
begin;

drop policy if exists role_insert on public.integration_transactions;
drop policy if exists role_update on public.integration_transactions;
drop policy if exists role_delete on public.integration_transactions;

revoke all privileges on table public.integration_transactions
  from anon, authenticated;

grant select on table public.integration_transactions to authenticated;

alter table public.integration_transactions enable row level security;

commit;
