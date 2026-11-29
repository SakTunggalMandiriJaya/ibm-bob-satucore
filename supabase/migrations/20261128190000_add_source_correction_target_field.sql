-- Add explicit canonical target to the immutable source-row correction ledger.
-- Nullable for backward compatibility with historical correction records.
ALTER TABLE public.source_row_corrections
  ADD COLUMN IF NOT EXISTS target_field text;

ALTER TABLE public.source_row_corrections
  DROP CONSTRAINT IF EXISTS source_row_corrections_target_field_check;

ALTER TABLE public.source_row_corrections
  ADD CONSTRAINT source_row_corrections_target_field_check
  CHECK (target_field IS NULL OR target_field IN ('name', 'identifier', 'birthDate', 'gender'));

COMMENT ON COLUMN public.source_row_corrections.target_field IS
  'Canonical Patient field explicitly corrected; NULL is reserved for historical records pending unambiguous mapping replay.';
