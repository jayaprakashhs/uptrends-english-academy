-- Permanently erase application-specific database rows and exclusively owned R2 objects.
BEGIN;

DO $$
DECLARE
  v_unreviewed text;
BEGIN
  SELECT string_agg(
    format('%I.%I (%I)', namespace.nspname, relation.relname, constraint_info.conname),
    ', '
  )
  INTO v_unreviewed
  FROM pg_constraint AS constraint_info
  JOIN pg_class AS relation ON relation.oid = constraint_info.conrelid
  JOIN pg_namespace AS namespace ON namespace.oid = relation.relnamespace
  WHERE constraint_info.contype = 'f'
    AND constraint_info.confrelid = 'public.applications'::regclass
    AND NOT (
      namespace.nspname = 'public'
      AND relation.relname = ANY (ARRAY[
        'application_payments',
        'application_payment_audit',
        'application_payment_historical_baseline',
        'application_fee_agreements',
        'application_notifications',
        'official_approval_email_state',
        'official_document_issuances',
        'official_document_email_attempts',
        'application_erasure_jobs',
        'application_erasure_write_leases'
      ])
    );
  IF v_unreviewed IS NOT NULL THEN
    RAISE EXCEPTION 'Permanent application erasure found unreviewed foreign keys to applications: %.', v_unreviewed;
  END IF;

  SELECT string_agg(
    format('%I.%I (%I)', namespace.nspname, relation.relname, constraint_info.conname),
    ', '
  )
  INTO v_unreviewed
  FROM pg_constraint AS constraint_info
  JOIN pg_class AS relation ON relation.oid = constraint_info.conrelid
  JOIN pg_namespace AS namespace ON namespace.oid = relation.relnamespace
  WHERE constraint_info.contype = 'f'
    AND constraint_info.confrelid = 'public.application_payments'::regclass
    AND NOT (
      namespace.nspname = 'public'
      AND relation.relname = ANY (ARRAY[
        'application_payment_audit',
        'application_payment_historical_baseline'
      ])
    );
  IF v_unreviewed IS NOT NULL THEN
    RAISE EXCEPTION 'Permanent application erasure found unreviewed foreign keys to application_payments: %.', v_unreviewed;
  END IF;

  SELECT string_agg(
    format('%I.%I (%I)', namespace.nspname, relation.relname, constraint_info.conname),
    ', '
  )
  INTO v_unreviewed
  FROM pg_constraint AS constraint_info
  JOIN pg_class AS relation ON relation.oid = constraint_info.conrelid
  JOIN pg_namespace AS namespace ON namespace.oid = relation.relnamespace
  WHERE constraint_info.contype = 'f'
    AND constraint_info.confrelid = 'public.official_document_issuances'::regclass
    AND NOT (
      namespace.nspname = 'public'
      AND relation.relname = 'application_notifications'
    );
  IF v_unreviewed IS NOT NULL THEN
    RAISE EXCEPTION 'Permanent application erasure found unreviewed foreign keys to official_document_issuances: %.', v_unreviewed;
  END IF;

  IF to_regclass('public.official_document_email_attempts') IS NULL
     OR to_regclass('public.application_erasure_jobs') IS NULL
     OR to_regclass('public.application_erasure_write_leases') IS NULL THEN
    RAISE EXCEPTION 'Permanent application erasure requires email-attempt and tracked-erasure tables.';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.is_application_erasure_object_key(
  p_application_id uuid,
  p_object_key text
)
RETURNS boolean
LANGUAGE sql
STABLE
STRICT
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.applications AS application
    WHERE application.id = p_application_id
      AND (
        (
          p_object_key = application.photo_object_key
          AND p_object_key ~* (
            '^applications/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp)$'
          )
          AND NOT EXISTS (
            SELECT 1
            FROM public.applications AS other_application
            WHERE other_application.id <> application.id
              AND other_application.photo_object_key = p_object_key
          )
          AND NOT EXISTS (
            SELECT 1
            FROM public.official_document_issuances AS other_issuance
            WHERE other_issuance.snapshot #>> '{application,photo_object_key}' = p_object_key
              AND NOT (
                other_issuance.application_id = application.id
                OR (
                  other_issuance.application_id IS NULL
                  AND other_issuance.application_reference = application.application_reference
                )
              )
          )
        )
        OR (
          (
            p_object_key ~* (
              '^official-documents/' || application.id::text || '\.pdf$'
            )
            OR p_object_key ~* (
              '^official-documents/' || application.id::text ||
              '/(v[0-9]+-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|receipt(-v2)?-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.pdf$'
            )
          )
          AND NOT EXISTS (
            SELECT 1
            FROM public.official_document_issuances AS other_issuance
            WHERE other_issuance.pdf_object_key = p_object_key
              AND NOT (
                other_issuance.application_id = application.id
                OR (
                  other_issuance.application_id IS NULL
                  AND other_issuance.application_reference = application.application_reference
                )
              )
          )
          AND NOT EXISTS (
            SELECT 1
            FROM public.application_payments AS other_payment
            WHERE other_payment.receipt_object_key = p_object_key
              AND NOT (
                other_payment.application_id = application.id
                OR (
                  other_payment.application_id IS NULL
                  AND other_payment.application_reference = application.application_reference
                )
              )
          )
        )
      )
  );
$$;

REVOKE ALL ON FUNCTION public.is_application_erasure_object_key(uuid, text)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.begin_application_erasure(
  p_application_id uuid,
  p_deleted_by uuid
)
RETURNS TABLE (
  job_id uuid,
  application_id uuid,
  status text,
  object_keys text[]
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_application public.applications%ROWTYPE;
  v_job public.application_erasure_jobs%ROWTYPE;
  v_keys text[];
BEGIN
  IF p_deleted_by IS NULL OR NOT EXISTS (
    SELECT 1
    FROM public.admin_profiles
    WHERE id = p_deleted_by
      AND role IN ('admin', 'super_admin')
      AND is_active = true
  ) THEN
    RAISE EXCEPTION 'application_erasure_admin_required' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_application
  FROM public.applications
  WHERE id = p_application_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.official_document_issuances AS issuance
    WHERE (
      issuance.application_id = v_application.id
      OR issuance.application_reference = v_application.application_reference
      OR issuance.snapshot #>> '{application,id}' = v_application.id::text
    )
      AND (
        (issuance.application_id IS NOT NULL AND issuance.application_id <> v_application.id)
        OR issuance.application_reference IS DISTINCT FROM v_application.application_reference
        OR (
          issuance.snapshot #>> '{application,id}' IS NOT NULL
          AND issuance.snapshot #>> '{application,id}' <> v_application.id::text
        )
      )
  ) OR EXISTS (
    SELECT 1
    FROM public.application_payments AS payment
    WHERE (
      payment.application_id = v_application.id
      OR payment.application_reference = v_application.application_reference
    )
      AND (
        (payment.application_id IS NOT NULL AND payment.application_id <> v_application.id)
        OR (
          payment.application_id = v_application.id
          AND payment.application_reference IS DISTINCT FROM v_application.application_reference
        )
      )
  ) OR EXISTS (
    SELECT 1
    FROM public.application_fee_agreements AS agreement
    WHERE (
      agreement.application_id = v_application.id
      OR agreement.application_reference = v_application.application_reference
    )
      AND (
        (agreement.application_id IS NOT NULL AND agreement.application_id <> v_application.id)
        OR (
          agreement.application_id = v_application.id
          AND agreement.application_reference IS DISTINCT FROM v_application.application_reference
        )
      )
  ) OR EXISTS (
    SELECT 1
    FROM public.application_payment_historical_baseline AS baseline
    WHERE (
      baseline.application_id = v_application.id
      OR baseline.application_reference = v_application.application_reference
    )
      AND baseline.application_id IS NOT NULL
      AND baseline.application_id <> v_application.id
  ) OR EXISTS (
    SELECT 1
    FROM public.application_payment_historical_baseline AS baseline
    JOIN public.application_payments AS payment
      ON payment.id = baseline.payment_id
    WHERE (
      baseline.application_id = v_application.id
      AND payment.application_reference IS DISTINCT FROM v_application.application_reference
    ) OR (
      baseline.application_id = v_application.id
      AND payment.application_id IS NOT NULL
      AND payment.application_id <> v_application.id
    ) OR (
      baseline.application_reference = v_application.application_reference
      AND payment.application_id IS NOT NULL
      AND payment.application_id <> v_application.id
    ) OR (
      payment.application_id = v_application.id
      AND baseline.application_reference IS DISTINCT FROM v_application.application_reference
    ) OR (
      payment.application_id = v_application.id
      AND baseline.application_id IS NOT NULL
      AND baseline.application_id <> v_application.id
    )
  ) OR EXISTS (
    SELECT 1
    FROM public.application_payment_audit AS audit
    LEFT JOIN public.application_payments AS payment
      ON payment.id = audit.payment_id
    WHERE (
      audit.application_id = v_application.id
      AND audit.application_reference IS DISTINCT FROM v_application.application_reference
    ) OR (
      audit.application_reference = v_application.application_reference
      AND audit.application_id IS NOT NULL
      AND audit.application_id <> v_application.id
    ) OR (
      audit.application_id = v_application.id
      AND payment.application_id IS NOT NULL
      AND payment.application_id <> v_application.id
    ) OR (
      payment.application_id = v_application.id
      AND audit.application_reference IS DISTINCT FROM v_application.application_reference
    ) OR (
      audit.application_id = v_application.id
      AND payment.id IS NOT NULL
      AND payment.application_reference IS DISTINCT FROM v_application.application_reference
    ) OR (
      audit.application_reference = v_application.application_reference
      AND payment.id IS NOT NULL
      AND payment.application_id IS NOT NULL
      AND payment.application_id <> v_application.id
    )
  ) OR EXISTS (
    SELECT 1
    FROM public.application_notifications AS notification
    JOIN public.official_document_issuances AS issuance
      ON issuance.id = notification.official_document_issuance_id
    WHERE (
      notification.application_id = v_application.id
      OR issuance.application_id = v_application.id
      OR issuance.application_reference = v_application.application_reference
    )
      AND (
        notification.application_id IS NOT NULL
        AND notification.application_id <> v_application.id
        OR (issuance.application_id IS NOT NULL AND issuance.application_id <> v_application.id)
        OR issuance.application_reference IS DISTINCT FROM v_application.application_reference
      )
  ) THEN
    RAISE EXCEPTION 'application_erasure_dependency_conflict' USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.official_document_issuances AS issuance
    WHERE (
      issuance.application_id = v_application.id
      OR issuance.application_reference = v_application.application_reference
      OR issuance.snapshot #>> '{application,id}' = v_application.id::text
    )
      AND issuance.pdf_object_key IS NOT NULL
      AND NOT public.is_application_erasure_object_key(
        v_application.id,
        issuance.pdf_object_key
      )
  ) OR EXISTS (
    SELECT 1
    FROM public.application_payments AS payment
    WHERE (
      payment.application_id = v_application.id
      OR payment.application_reference = v_application.application_reference
    )
      AND payment.receipt_object_key IS NOT NULL
      AND NOT public.is_application_erasure_object_key(
        v_application.id,
        payment.receipt_object_key
      )
  ) THEN
    RAISE EXCEPTION 'application_erasure_object_key_unverified' USING ERRCODE = '55000';
  END IF;

  IF v_application.photo_object_key IS NOT NULL
     AND NOT public.is_application_erasure_object_key(
       v_application.id,
       v_application.photo_object_key
     ) THEN
    RAISE EXCEPTION 'application_erasure_photo_not_exclusive' USING ERRCODE = '55000';
  END IF;

  DELETE FROM public.application_erasure_write_leases
  WHERE application_erasure_write_leases.application_id = v_application.id
    AND expires_at <= now();
  IF EXISTS (
    SELECT 1
    FROM public.application_erasure_write_leases AS lease
    WHERE lease.application_id = v_application.id
      AND lease.expires_at > now()
  ) THEN
    RAISE EXCEPTION 'application_erasure_writes_active' USING ERRCODE = '55000';
  END IF;

  SELECT * INTO v_job
  FROM public.application_erasure_jobs
  WHERE application_erasure_jobs.application_id = v_application.id
  FOR UPDATE;
  IF NOT FOUND THEN
    INSERT INTO public.application_erasure_jobs (application_id, deleted_by, status)
    VALUES (v_application.id, p_deleted_by, 'storage_pending')
    RETURNING * INTO v_job;
  END IF;

  SELECT COALESCE(array_agg(DISTINCT key ORDER BY key), ARRAY[]::text[])
  INTO v_keys
  FROM (
    SELECT v_application.photo_object_key AS key
    UNION ALL
    SELECT 'official-documents/' || v_application.id::text || '.pdf'
    UNION ALL
    SELECT issuance.pdf_object_key
    FROM public.official_document_issuances AS issuance
    WHERE issuance.application_id = v_application.id
       OR issuance.application_reference = v_application.application_reference
       OR issuance.snapshot #>> '{application,id}' = v_application.id::text
    UNION ALL
    SELECT payment.receipt_object_key
    FROM public.application_payments AS payment
    WHERE payment.application_id = v_application.id
       OR payment.application_reference = v_application.application_reference
  ) AS referenced_keys
  WHERE key IS NOT NULL
    AND btrim(key) <> ''
    AND public.is_application_erasure_object_key(v_application.id, key);

  RETURN QUERY SELECT v_job.id, v_application.id, v_job.status, v_keys;
END;
$$;

CREATE OR REPLACE FUNCTION public.record_application_erasure_objects(
  p_job_id uuid,
  p_object_keys text[]
)
RETURNS TABLE (job_id uuid, application_id uuid, status text, object_keys text[])
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_job public.application_erasure_jobs%ROWTYPE;
  v_application public.applications%ROWTYPE;
  v_all_keys text[];
BEGIN
  SELECT * INTO v_job
  FROM public.application_erasure_jobs
  WHERE id = p_job_id
  FOR UPDATE;
  IF NOT FOUND OR v_job.application_id IS NULL THEN
    RAISE EXCEPTION 'application_erasure_job_not_found' USING ERRCODE = 'P0002';
  END IF;

  SELECT * INTO v_application
  FROM public.applications
  WHERE id = v_job.application_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'application_erasure_job_not_found' USING ERRCODE = 'P0002';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM unnest(COALESCE(p_object_keys, ARRAY[]::text[])) AS candidate(key)
    WHERE candidate.key IS NULL
       OR NOT public.is_application_erasure_object_key(v_job.application_id, candidate.key)
  ) OR EXISTS (
    SELECT 1
    FROM (
      SELECT v_application.photo_object_key AS key
      UNION ALL
      SELECT 'official-documents/' || v_application.id::text || '.pdf'
      UNION ALL
      SELECT issuance.pdf_object_key
      FROM public.official_document_issuances AS issuance
      WHERE issuance.application_id = v_application.id
         OR issuance.application_reference = v_application.application_reference
         OR issuance.snapshot #>> '{application,id}' = v_application.id::text
      UNION ALL
      SELECT payment.receipt_object_key
      FROM public.application_payments AS payment
      WHERE payment.application_id = v_application.id
         OR payment.application_reference = v_application.application_reference
    ) AS expected(key)
    WHERE expected.key IS NOT NULL
      AND btrim(expected.key) <> ''
      AND public.is_application_erasure_object_key(v_application.id, expected.key)
      AND NOT expected.key = ANY(COALESCE(p_object_keys, ARRAY[]::text[]))
  ) THEN
    RAISE EXCEPTION 'application_erasure_object_key_unverified' USING ERRCODE = '22023';
  END IF;

  SELECT COALESCE(array_agg(DISTINCT key ORDER BY key), ARRAY[]::text[])
  INTO v_all_keys
  FROM (
    SELECT jsonb_array_elements_text(v_job.object_keys) AS key
    UNION ALL
    SELECT unnest(COALESCE(p_object_keys, ARRAY[]::text[]))
  ) AS keys;

  UPDATE public.application_erasure_jobs
  SET object_keys = to_jsonb(v_all_keys),
      status = 'storage_pending',
      last_error_code = NULL,
      updated_at = now()
  WHERE id = p_job_id;

  RETURN QUERY SELECT p_job_id, v_job.application_id, 'storage_pending'::text, v_all_keys;
END;
$$;

REVOKE ALL ON FUNCTION public.complete_application_erasure(uuid, text[], uuid)
 FROM PUBLIC, anon, authenticated, service_role;
DROP FUNCTION public.complete_application_erasure(uuid, text[], uuid);

CREATE FUNCTION public.complete_application_erasure(
  p_job_id uuid,
  p_verified_object_keys text[],
  p_actor_id uuid
)
RETURNS TABLE (
  job_id uuid,
  status text,
  deleted_counts jsonb,
  remaining_counts jsonb,
  completed_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_job public.application_erasure_jobs%ROWTYPE;
  v_application public.applications%ROWTYPE;
  v_application_id uuid;
  v_application_reference text;
  v_deleted jsonb;
  v_remaining jsonb;
  v_deleted_applications integer := 0;
  v_deleted_jobs integer := 0;
  v_deleted_leases integer := 0;
  v_completed_at timestamptz;
BEGIN
  IF p_actor_id IS NULL OR NOT EXISTS (
    SELECT 1
    FROM public.admin_profiles
    WHERE id = p_actor_id
      AND role IN ('admin', 'super_admin')
      AND is_active = true
  ) THEN
    RAISE EXCEPTION 'application_erasure_admin_required' USING ERRCODE = '42501';
  END IF;

  SELECT job.application_id INTO v_application_id
  FROM public.application_erasure_jobs AS job
  WHERE job.id = p_job_id;
  IF NOT FOUND OR v_application_id IS NULL THEN
    RAISE EXCEPTION 'application_erasure_job_not_found' USING ERRCODE = 'P0002';
  END IF;

  SELECT * INTO v_application
  FROM public.applications
  WHERE id = v_application_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'application_erasure_job_not_found' USING ERRCODE = 'P0002';
  END IF;
  v_application_reference := v_application.application_reference;

  SELECT * INTO v_job
  FROM public.application_erasure_jobs
  WHERE id = p_job_id
  FOR UPDATE;
  IF NOT FOUND OR v_job.application_id IS DISTINCT FROM v_application_id THEN
    RAISE EXCEPTION 'application_erasure_job_not_found' USING ERRCODE = 'P0002';
  END IF;
  IF v_job.object_keys IS DISTINCT FROM to_jsonb(
    COALESCE(
      (
        SELECT array_agg(DISTINCT key ORDER BY key)
        FROM unnest(COALESCE(p_verified_object_keys, ARRAY[]::text[])) AS verified(key)
      ),
      ARRAY[]::text[]
    )
  ) THEN
    RAISE EXCEPTION 'application_erasure_storage_not_verified' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM public.application_erasure_write_leases AS lease
    WHERE lease.application_id = v_application_id
      AND lease.expires_at > now()
  ) THEN
    RAISE EXCEPTION 'application_erasure_writes_active' USING ERRCODE = '55000';
  END IF;

  PERFORM set_config('app.application_erasure_worker', 'on', true);

  WITH deleted AS (
    DELETE FROM public.application_contact_registry
    WHERE source_table = 'applications'
      AND source_id = v_application_id
    RETURNING 1
  )
  SELECT count(*)::integer INTO v_deleted_jobs FROM deleted;
  v_deleted := jsonb_build_object('application_contact_registry', v_deleted_jobs);

  WITH deleted AS (
    DELETE FROM public.official_document_email_attempts
    WHERE application_id = v_application_id
    RETURNING 1
  )
  SELECT v_deleted || jsonb_build_object('official_document_email_attempts', count(*)::integer)
  INTO v_deleted FROM deleted;

  WITH deleted AS (
    DELETE FROM public.application_notifications AS notification
    WHERE notification.application_id = v_application_id
       OR notification.official_document_issuance_id IN (
         SELECT issuance.id
         FROM public.official_document_issuances AS issuance
         WHERE issuance.application_id = v_application_id
            OR issuance.application_reference = v_application_reference
            OR issuance.snapshot #>> '{application,id}' = v_application_id::text
       )
    RETURNING 1
  )
  SELECT v_deleted || jsonb_build_object('application_notifications', count(*)::integer)
  INTO v_deleted FROM deleted;

  WITH deleted AS (
    DELETE FROM public.official_approval_email_state
    WHERE application_id = v_application_id
    RETURNING 1
  )
  SELECT v_deleted || jsonb_build_object('official_approval_email_state', count(*)::integer)
  INTO v_deleted FROM deleted;

  WITH deleted AS (
    DELETE FROM public.application_payment_audit AS audit
    WHERE audit.application_id = v_application_id
       OR audit.application_reference = v_application_reference
       OR audit.payment_id IN (
         SELECT payment.id
         FROM public.application_payments AS payment
         WHERE payment.application_id = v_application_id
            OR payment.application_reference = v_application_reference
       )
    RETURNING 1
  )
  SELECT v_deleted || jsonb_build_object('application_payment_audit', count(*)::integer)
  INTO v_deleted FROM deleted;

  WITH deleted AS (
    DELETE FROM public.application_payment_historical_baseline AS baseline
    WHERE baseline.application_id = v_application_id
       OR baseline.application_reference = v_application_reference
       OR baseline.payment_id IN (
         SELECT payment.id
         FROM public.application_payments AS payment
         WHERE payment.application_id = v_application_id
            OR payment.application_reference = v_application_reference
       )
    RETURNING 1
  )
  SELECT v_deleted || jsonb_build_object('application_payment_historical_baseline', count(*)::integer)
  INTO v_deleted FROM deleted;

  WITH deleted AS (
    DELETE FROM public.application_fee_agreements
    WHERE application_id = v_application_id
       OR application_reference = v_application_reference
    RETURNING 1
  )
  SELECT v_deleted || jsonb_build_object('application_fee_agreements', count(*)::integer)
  INTO v_deleted FROM deleted;

  WITH deleted AS (
    DELETE FROM public.application_payments
    WHERE application_id = v_application_id
       OR application_reference = v_application_reference
    RETURNING 1
  )
  SELECT v_deleted || jsonb_build_object('application_payments', count(*)::integer)
  INTO v_deleted FROM deleted;

  WITH deleted AS (
    DELETE FROM public.official_document_issuances
    WHERE application_id = v_application_id
       OR application_reference = v_application_reference
       OR snapshot #>> '{application,id}' = v_application_id::text
    RETURNING 1
  )
  SELECT v_deleted || jsonb_build_object('official_document_issuances', count(*)::integer)
  INTO v_deleted FROM deleted;

  WITH deleted AS (
    DELETE FROM public.application_erasure_jobs
    WHERE application_id = v_application_id
    RETURNING 1
  )
  SELECT count(*)::integer INTO v_deleted_jobs FROM deleted;
  IF v_deleted_jobs < 1 THEN
    RAISE EXCEPTION 'application_erasure_job_delete_failed' USING ERRCODE = '40001';
  END IF;

  DELETE FROM public.application_erasure_write_leases
  WHERE application_id = v_application_id;
  GET DIAGNOSTICS v_deleted_leases = ROW_COUNT;

  DELETE FROM public.applications
  WHERE id = v_application_id;
  GET DIAGNOSTICS v_deleted_applications = ROW_COUNT;
  IF v_deleted_applications <> 1 THEN
    RAISE EXCEPTION 'application_erasure_application_delete_failed' USING ERRCODE = '40001';
  END IF;

  v_deleted := v_deleted || jsonb_build_object(
    'application_erasure_write_leases', v_deleted_leases,
    'application_erasure_jobs', v_deleted_jobs,
    'applications', v_deleted_applications
  );

  SELECT jsonb_build_object(
    'applications', (SELECT count(*) FROM public.applications WHERE id = v_application_id),
    'application_contact_registry', (SELECT count(*) FROM public.application_contact_registry WHERE source_table = 'applications' AND source_id = v_application_id),
    'application_notifications', (SELECT count(*) FROM public.application_notifications WHERE application_id = v_application_id),
    'official_approval_email_state', (SELECT count(*) FROM public.official_approval_email_state WHERE application_id = v_application_id),
    'official_document_email_attempts', (SELECT count(*) FROM public.official_document_email_attempts WHERE application_id = v_application_id),
    'official_document_issuances', (SELECT count(*) FROM public.official_document_issuances WHERE application_id = v_application_id OR application_reference = v_application_reference OR snapshot #>> '{application,id}' = v_application_id::text),
    'application_payments', (SELECT count(*) FROM public.application_payments WHERE application_id = v_application_id OR application_reference = v_application_reference),
    'application_fee_agreements', (SELECT count(*) FROM public.application_fee_agreements WHERE application_id = v_application_id OR application_reference = v_application_reference),
    'application_payment_audit', (SELECT count(*) FROM public.application_payment_audit WHERE application_id = v_application_id OR application_reference = v_application_reference),
    'application_payment_historical_baseline', (SELECT count(*) FROM public.application_payment_historical_baseline WHERE application_id = v_application_id OR application_reference = v_application_reference),
    'application_erasure_jobs', (SELECT count(*) FROM public.application_erasure_jobs WHERE application_id = v_application_id),
    'application_erasure_write_leases', (SELECT count(*) FROM public.application_erasure_write_leases WHERE application_id = v_application_id)
  )
  INTO v_remaining;

  IF EXISTS (
    SELECT 1
    FROM jsonb_each_text(v_remaining) AS item(name, remaining)
    WHERE item.remaining::integer <> 0
  ) THEN
    RAISE EXCEPTION 'application_erasure_database_verification_failed' USING ERRCODE = '40001';
  END IF;

  v_completed_at := now();
  RETURN QUERY SELECT p_job_id, 'completed'::text, v_deleted, v_remaining, v_completed_at;
END;
$$;

REVOKE ALL ON FUNCTION public.begin_application_erasure(uuid, uuid)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.record_application_erasure_objects(uuid, text[])
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.complete_application_erasure(uuid, text[], uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.begin_application_erasure(uuid, uuid),
  public.record_application_erasure_objects(uuid, text[]),
  public.complete_application_erasure(uuid, text[], uuid)
  TO service_role;

COMMIT;
