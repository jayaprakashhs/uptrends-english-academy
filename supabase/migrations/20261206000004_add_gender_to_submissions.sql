BEGIN;

ALTER TABLE public.applications
  ADD COLUMN IF NOT EXISTS gender TEXT
  CHECK (gender IS NULL OR gender IN ('Male', 'Female', 'Other'));

ALTER TABLE public.demo_class_requests
  ADD COLUMN IF NOT EXISTS gender TEXT
  CHECK (gender IS NULL OR gender IN ('Male', 'Female', 'Other'));

ALTER TABLE public.callback_requests
  ADD COLUMN IF NOT EXISTS gender TEXT
  CHECK (gender IS NULL OR gender IN ('Male', 'Female', 'Other'));

CREATE OR REPLACE FUNCTION public.build_official_document_snapshot(
  p_application_id uuid,
  p_joining_information jsonb DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_application public.applications%ROWTYPE;
  v_program public.programs%ROWTYPE;
  v_settings jsonb;
  v_joining jsonb;
BEGIN
  SELECT * INTO v_application
  FROM public.applications
  WHERE id = p_application_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Application record not found.';
  END IF;

  IF v_application.program_id IS NOT NULL THEN
    SELECT * INTO v_program
    FROM public.programs
    WHERE id = v_application.program_id;
  END IF;
  SELECT document_data INTO v_settings
  FROM public.official_document_settings
  WHERE setting_key = 'admission_approval';

  v_joining := p_joining_information;
  IF v_joining IS NULL THEN
    SELECT issuance.snapshot -> 'joining_information'
    INTO v_joining
    FROM public.official_document_issuances AS issuance
    WHERE issuance.application_id = p_application_id
      AND issuance.issuance_type = 'approval'
    ORDER BY issuance.version_number DESC
    LIMIT 1;
  END IF;

  RETURN jsonb_build_object(
    'application', jsonb_build_object(
      'id', v_application.id,
      'application_reference', v_application.application_reference,
      'student_id', v_application.student_id,
      'student_name', v_application.student_name,
      'email', v_application.email,
      'mobile', v_application.mobile,
      'gender', v_application.gender,
      'qualification', v_application.qualification,
      'qualification_category', v_application.qualification_category,
      'parent_phone', v_application.parent_phone,
      'parent_email', v_application.parent_email,
      'school_name', v_application.school_name,
      'college_name', v_application.college_name,
      'occupation', v_application.occupation,
      'place', v_application.place,
      'city', v_application.city,
      'date_of_birth', v_application.date_of_birth,
      'address', v_application.address,
      'photo_object_key', v_application.photo_object_key,
      'program_id', v_application.program_id,
      'program_name', v_application.program_name,
      'approved_at', v_application.approved_at
    ),
    'program', jsonb_build_object(
      'id', v_application.program_id,
      'name', COALESCE(v_program.title, v_application.program_name),
      'duration', v_program.duration,
      'mode', v_program.course_mode,
      'level', v_program.level
    ),
    'document_settings', COALESCE(v_settings, '{}'::jsonb),
    'joining_information', COALESCE(v_joining, '{}'::jsonb)
  );
END;
$$;

COMMIT;