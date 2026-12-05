BEGIN;

ALTER TABLE public.callback_requests
  ADD COLUMN IF NOT EXISTS internal_notes TEXT;

GRANT UPDATE (internal_notes)
  ON TABLE public.callback_requests
  TO authenticated;

DROP TRIGGER IF EXISTS trg_admin_request_badge_change ON public.callback_requests;
CREATE TRIGGER trg_admin_request_badge_change
  AFTER INSERT OR UPDATE OF status OR DELETE ON public.callback_requests
  FOR EACH ROW EXECUTE FUNCTION public.broadcast_admin_request_badge_change();

COMMIT;
