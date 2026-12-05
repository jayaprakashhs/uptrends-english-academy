BEGIN;

ALTER TABLE public.demo_class_requests
  ADD COLUMN IF NOT EXISTS program_name TEXT;

COMMIT;
