-- Align immutable Patient Draft revision history with the supported Patient Draft lifecycle.
-- patient_drafts already permits warning; record_patient_draft_revision copies
-- that exact status into patient_draft_revisions. Keep the history faithful.
-- No existing rows or validation/identity guards are changed.

begin;

alter table public.patient_draft_revisions
  drop constraint if exists patient_draft_revisions_status_check;

alter table public.patient_draft_revisions
  add constraint patient_draft_revisions_status_check
  check (
    status = any (
      array['draft'::text, 'validated'::text, 'warning'::text, 'stale'::text]
    )
  );

commit;
