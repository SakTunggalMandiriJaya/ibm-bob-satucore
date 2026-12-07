-- Keep data_imports.processed_rows synchronized with import_rows.processing_status.
-- The counter represents source rows whose processing_status is 'processed'.
begin;

create or replace function private.sync_data_import_processed_rows()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_old_delta integer := 0;
  v_new_delta integer := 0;
begin
  if tg_op in ('UPDATE', 'DELETE') and old.processing_status = 'processed' then
    v_old_delta := -1;
  end if;

  if tg_op in ('INSERT', 'UPDATE') and new.processing_status = 'processed' then
    v_new_delta := 1;
  end if;

  if tg_op = 'UPDATE'
     and (old.tenant_id is distinct from new.tenant_id
       or old.import_id is distinct from new.import_id) then
    if v_old_delta <> 0 then
      update public.data_imports
         set processed_rows = greatest(0, processed_rows + v_old_delta),
             updated_at = now()
       where id = old.import_id
         and tenant_id = old.tenant_id;
    end if;

    if v_new_delta <> 0 then
      update public.data_imports
         set processed_rows = greatest(0, processed_rows + v_new_delta),
             updated_at = now()
       where id = new.import_id
         and tenant_id = new.tenant_id;
    end if;
  else
    if tg_op = 'DELETE' then
      if v_old_delta <> 0 then
        update public.data_imports
           set processed_rows = greatest(0, processed_rows + v_old_delta),
               updated_at = now()
         where id = old.import_id
           and tenant_id = old.tenant_id;
      end if;
    elsif tg_op = 'INSERT' or v_old_delta + v_new_delta <> 0 then
      update public.data_imports
         set processed_rows = greatest(0, processed_rows + v_old_delta + v_new_delta),
             updated_at = now()
       where id = new.import_id
         and tenant_id = new.tenant_id;
    end if;
  end if;

  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$function$;

revoke all on function private.sync_data_import_processed_rows() from public, anon, authenticated;

drop trigger if exists trg_sync_data_import_processed_rows on public.import_rows;

create trigger trg_sync_data_import_processed_rows
after insert or delete or update of tenant_id, import_id, processing_status
on public.import_rows
for each row
execute function private.sync_data_import_processed_rows();

-- Reconcile counters already written before the trigger existed.
update public.data_imports di
   set processed_rows = (
     select count(*)::integer
     from public.import_rows ir
     where ir.tenant_id = di.tenant_id
       and ir.import_id = di.id
       and ir.processing_status = 'processed'
   ),
   updated_at = now()
 where di.processed_rows is distinct from (
   select count(*)::integer
   from public.import_rows ir
   where ir.tenant_id = di.tenant_id
     and ir.import_id = di.id
     and ir.processing_status = 'processed'
 );

commit;
