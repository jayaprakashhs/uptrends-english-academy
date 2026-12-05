BEGIN;

ALTER TABLE public.demo_class_requests
  ADD COLUMN IF NOT EXISTS internal_notes TEXT;

COMMIT;
