-- =============================================================================
-- V32 — self-onboarding SECURITY DEFINER functions.
--
-- SECURITY-SENSITIVE (authorization/RLS): needs human sign-off.
--
-- Pattern of V17/V28/V29: SECURITY DEFINER, search_path pinned (pg_temp last),
-- EXECUTE revoked from PUBLIC and granted to the app role, authorization check
-- INSIDE the function (SQLSTATE 42501). Error codes: 42501 not permitted,
-- 22023 invalid input, P0002 target not found, 55000 target not in the required
-- state, 23505 + CONSTRAINT patient_primary_doctor_set when a primary doctor is
-- already linked.
--
--   auth_signup_user              pre-login: creates a pending_review patient/doctor
--   onboarding_my_status          own status, role and latest rejection reason
--   onboarding_list_hospitals     active hospitals (id, name)
--   doctor_submit_profile         doctor name + hospital choice (inactive affiliation)
--   onboarding_reapply            rejected -> pending_review
--   admin_list_review_queue       admin-only review queue
--   admin_review_user             admin-only approve / reject (reason required)
--   patient_search_doctors        active patient: name search over active doctors
--   patient_connect_doctor        active patient: link the (single) primary doctor
--   care_team_user_ids            V29 function, now also requires an active caller
--
-- auth_create_user (V17) is NOT dropped here: the auth adapter still calls it
-- until the signup FEAT switches to auth_signup_user; the follow-up migration
-- drops it.
-- =============================================================================

-- ── Sign-up (pre-login, like auth_create_user) ──────────────────────────────
CREATE FUNCTION auth_signup_user(p_id UUID, p_role user_role, p_display_name TEXT,
                                 p_email CITEXT, p_phone_number TEXT)
RETURNS TABLE (id UUID, role user_role, display_name TEXT, email CITEXT,
               phone_number TEXT, status user_status, linked_patient_id UUID)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_patient UUID;
BEGIN
    IF p_role NOT IN ('patient', 'doctor') THEN
        RAISE EXCEPTION 'auth_signup_user: role must be patient or doctor'
            USING ERRCODE = '22023';
    END IF;
    IF p_role = 'patient' THEN
        v_patient := uuid_generate_v4();
        INSERT INTO patients (id, name, max_id)
        VALUES (v_patient, p_display_name,
                'PENDING-' || substr(replace(p_id::text, '-', ''), 1, 12));
    END IF;
    PERFORM set_config('app.status_reason', 'signup', true);
    INSERT INTO users AS u (id, role, display_name, email, phone_number, status,
                            linked_patient_id)
    VALUES (p_id, p_role, p_display_name, p_email, p_phone_number, 'pending_review',
            v_patient);
    RETURN QUERY
        SELECT x.id, x.role, x.display_name, x.email, x.phone_number, x.status,
               x.linked_patient_id
          FROM users x WHERE x.id = p_id;
END;
$$;

-- ── Own status ──────────────────────────────────────────────────────────────
CREATE FUNCTION onboarding_my_status()
RETURNS TABLE (status user_status, role user_role, rejection_reason TEXT)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF public.app_current_user_id() IS NULL THEN
        RAISE EXCEPTION 'onboarding_my_status: no session user' USING ERRCODE = '42501';
    END IF;
    RETURN QUERY
        SELECT u.status, u.role,
               (SELECT h.reason FROM user_status_history h
                 WHERE h.user_id = u.id AND h.to_status = 'rejected'
                   AND u.status = 'rejected'
                 ORDER BY h.created_at DESC, h.id DESC LIMIT 1)
          FROM users u WHERE u.id = public.app_current_user_id();
END;
$$;

CREATE FUNCTION onboarding_list_hospitals()
RETURNS TABLE (id UUID, hospital_name TEXT)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF public.app_current_user_id() IS NULL
       OR public.app_current_role() NOT IN ('patient', 'caregiver', 'doctor', 'admin') THEN
        RAISE EXCEPTION 'onboarding_list_hospitals: not permitted' USING ERRCODE = '42501';
    END IF;
    RETURN QUERY
        SELECT h.id, h.hospital_name FROM hospitals h
         WHERE h.status = 'active' ORDER BY h.hospital_name, h.id;
END;
$$;

-- ── Doctor profile ──────────────────────────────────────────────────────────
CREATE FUNCTION doctor_submit_profile(p_display_name TEXT, p_hospital_id UUID,
                                      p_role_at_hospital TEXT)
RETURNS VOID
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_uid    UUID := public.app_current_user_id();
    v_status TEXT := public.app_session_user_status();
BEGIN
    IF public.app_current_role() IS DISTINCT FROM 'doctor' OR v_uid IS NULL
       OR v_status NOT IN ('pending_review', 'rejected') THEN
        RAISE EXCEPTION 'doctor_submit_profile: not permitted' USING ERRCODE = '42501';
    END IF;
    IF p_display_name IS NULL OR btrim(p_display_name) = '' THEN
        RAISE EXCEPTION 'doctor_submit_profile: display name is required'
            USING ERRCODE = '22023';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM hospitals h WHERE h.id = p_hospital_id AND h.status = 'active') THEN
        RAISE EXCEPTION 'doctor_submit_profile: hospital not available' USING ERRCODE = '22023';
    END IF;
    UPDATE users SET display_name = btrim(p_display_name) WHERE id = v_uid;
    DELETE FROM hospital_doctor_affiliations a
     WHERE a.doctor_id = v_uid AND a.status = 'inactive';
    INSERT INTO hospital_doctor_affiliations
        (doctor_id, hospital_id, role_at_hospital, is_primary, status, granted_by)
    VALUES (v_uid, p_hospital_id, NULLIF(btrim(p_role_at_hospital), ''), true,
            'inactive', v_uid);
END;
$$;

-- ── Re-apply ────────────────────────────────────────────────────────────────
CREATE FUNCTION onboarding_reapply()
RETURNS user_status
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_uid UUID := public.app_current_user_id();
BEGIN
    IF v_uid IS NULL OR public.app_session_user_status() IS DISTINCT FROM 'rejected' THEN
        RAISE EXCEPTION 'onboarding_reapply: not permitted' USING ERRCODE = '42501';
    END IF;
    PERFORM set_config('app.status_reason', 'reapplied', true);
    UPDATE users SET status = 'pending_review' WHERE id = v_uid;
    RETURN 'pending_review';
END;
$$;

-- ── Admin review ────────────────────────────────────────────────────────────
CREATE FUNCTION admin_list_review_queue(p_status user_status DEFAULT 'pending_review')
RETURNS TABLE (user_id UUID, role user_role, status user_status, display_name TEXT,
               phone_number TEXT, created_at TIMESTAMPTZ, last_reason TEXT,
               patient_id UUID, patient_name TEXT, patient_max_id TEXT,
               patient_age_years NUMERIC, patient_sex CHAR,
               patient_date_of_operation DATE, patient_diagnosis TEXT,
               patient_histopathology TEXT, patient_anastomosis_type TEXT,
               patient_procedure_hospital_id UUID,
               hospital_id UUID, hospital_name TEXT, role_at_hospital TEXT,
               possible_duplicate BOOLEAN)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF public.app_current_role() IS DISTINCT FROM 'admin' THEN
        RAISE EXCEPTION 'admin_list_review_queue: admin only' USING ERRCODE = '42501';
    END IF;
    IF p_status NOT IN ('pending_review', 'rejected') THEN
        RAISE EXCEPTION 'admin_list_review_queue: status must be pending_review or rejected'
            USING ERRCODE = '22023';
    END IF;
    RETURN QUERY
        SELECT u.id, u.role, u.status, u.display_name, u.phone_number, u.created_at,
               (SELECT h.reason FROM user_status_history h WHERE h.user_id = u.id
                 ORDER BY h.created_at DESC, h.id DESC LIMIT 1),
               p.id, p.name, p.max_id, p.age_years, p.sex, p.date_of_operation,
               p.diagnosis, p.histopathology, p.anastomosis_type, p.procedure_hospital_id,
               a.hospital_id, ho.hospital_name, a.role_at_hospital,
               CASE u.role
                 WHEN 'patient' THEN
                   p.date_of_operation IS NOT NULL AND EXISTS (
                     SELECT 1 FROM users o JOIN patients op ON op.id = o.linked_patient_id
                      WHERE o.id <> u.id AND o.role = 'patient'
                        AND lower(btrim(op.name)) = lower(btrim(p.name))
                        AND op.date_of_operation = p.date_of_operation)
                 WHEN 'doctor' THEN
                   a.hospital_id IS NOT NULL AND EXISTS (
                     SELECT 1 FROM users o JOIN hospital_doctor_affiliations oa ON oa.doctor_id = o.id
                      WHERE o.id <> u.id AND o.role = 'doctor'
                        AND lower(btrim(o.display_name)) = lower(btrim(u.display_name))
                        AND oa.hospital_id = a.hospital_id)
                 ELSE false
               END
          FROM users u
          LEFT JOIN patients p ON p.id = u.linked_patient_id AND u.role = 'patient'
          LEFT JOIN hospital_doctor_affiliations a
                 ON a.doctor_id = u.id AND a.is_primary AND u.role = 'doctor'
          LEFT JOIN hospitals ho ON ho.id = a.hospital_id
         WHERE u.status = p_status AND u.role IN ('patient', 'doctor')
         ORDER BY u.created_at, u.id;
END;
$$;

CREATE FUNCTION admin_review_user(p_user_id UUID, p_decision TEXT, p_reason TEXT)
RETURNS user_status
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_user users%ROWTYPE;
    v_new  user_status;
BEGIN
    IF public.app_current_role() IS DISTINCT FROM 'admin' THEN
        RAISE EXCEPTION 'admin_review_user: admin only' USING ERRCODE = '42501';
    END IF;
    IF p_decision NOT IN ('approve', 'reject') THEN
        RAISE EXCEPTION 'admin_review_user: decision must be approve or reject'
            USING ERRCODE = '22023';
    END IF;
    IF p_decision = 'reject' AND (p_reason IS NULL OR btrim(p_reason) = '') THEN
        RAISE EXCEPTION 'admin_review_user: a rejection reason is required'
            USING ERRCODE = '22023';
    END IF;
    SELECT * INTO v_user FROM users u WHERE u.id = p_user_id FOR UPDATE;
    IF NOT FOUND OR v_user.role NOT IN ('patient', 'doctor') THEN
        RAISE EXCEPTION 'admin_review_user: user not found' USING ERRCODE = 'P0002';
    END IF;
    IF v_user.status <> 'pending_review' THEN
        RAISE EXCEPTION 'admin_review_user: user is not pending review' USING ERRCODE = '55000';
    END IF;
    IF p_decision = 'approve' THEN
        v_new := 'active';
        IF v_user.role = 'doctor' THEN
            IF NOT EXISTS (SELECT 1 FROM hospital_doctor_affiliations a
                            JOIN hospitals h ON h.id = a.hospital_id
                           WHERE a.doctor_id = p_user_id AND h.status = 'active') THEN
                RAISE EXCEPTION 'admin_review_user: doctor profile not submitted'
                    USING ERRCODE = '22023';
            END IF;
            UPDATE hospital_doctor_affiliations SET status = 'active'
             WHERE doctor_id = p_user_id AND status = 'inactive';
        END IF;
        PERFORM set_config('app.status_reason', COALESCE(NULLIF(btrim(p_reason), ''), 'approved'), true);
    ELSE
        v_new := 'rejected';
        PERFORM set_config('app.status_reason', btrim(p_reason), true);
    END IF;
    UPDATE users SET status = v_new WHERE id = p_user_id;
    RETURN v_new;
END;
$$;

-- ── Patient: find and link a doctor ─────────────────────────────────────────
CREATE FUNCTION patient_search_doctors(p_query TEXT)
RETURNS TABLE (doctor_id UUID, display_name TEXT, hospital_id UUID, hospital_name TEXT)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_q TEXT := btrim(COALESCE(p_query, ''));
BEGIN
    IF public.app_current_role() IS DISTINCT FROM 'patient'
       OR public.app_session_user_status() IS DISTINCT FROM 'active' THEN
        RAISE EXCEPTION 'patient_search_doctors: not permitted' USING ERRCODE = '42501';
    END IF;
    IF char_length(v_q) < 2 THEN
        RAISE EXCEPTION 'patient_search_doctors: query too short' USING ERRCODE = '22023';
    END IF;
    RETURN QUERY
        SELECT s.doctor_id, s.display_name, s.hospital_id, s.hospital_name
          FROM (
            SELECT DISTINCT ON (u.id) u.id AS doctor_id, u.display_name,
                   a.hospital_id, h.hospital_name
              FROM users u
              JOIN hospital_doctor_affiliations a ON a.doctor_id = u.id AND a.status = 'active'
              JOIN hospitals h ON h.id = a.hospital_id AND h.status = 'active'
             WHERE u.role = 'doctor' AND u.status = 'active'
               AND u.display_name ILIKE
                   '%' || replace(replace(replace(v_q, '\', '\\'), '%', '\%'), '_', '\_') || '%'
                   ESCAPE '\'
             ORDER BY u.id, a.is_primary DESC, h.hospital_name
          ) s
         ORDER BY s.display_name, s.doctor_id
         LIMIT 20;
END;
$$;

CREATE FUNCTION patient_connect_doctor(p_doctor_id UUID)
RETURNS VOID
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_pid     UUID := public.app_current_patient_id();
    v_uid     UUID := public.app_current_user_id();
    v_primary UUID;
BEGIN
    IF public.app_current_role() IS DISTINCT FROM 'patient' OR v_pid IS NULL
       OR public.app_session_user_status() IS DISTINCT FROM 'active' THEN
        RAISE EXCEPTION 'patient_connect_doctor: not permitted' USING ERRCODE = '42501';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM users u
                    JOIN hospital_doctor_affiliations a ON a.doctor_id = u.id AND a.status = 'active'
                    JOIN hospitals h ON h.id = a.hospital_id AND h.status = 'active'
                   WHERE u.id = p_doctor_id AND u.role = 'doctor' AND u.status = 'active') THEN
        RAISE EXCEPTION 'patient_connect_doctor: doctor not available' USING ERRCODE = '22023';
    END IF;
    SELECT p.primary_doctor_id INTO v_primary FROM patients p WHERE p.id = v_pid FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'patient_connect_doctor: not permitted' USING ERRCODE = '42501';
    END IF;
    IF v_primary IS NOT NULL THEN
        RAISE EXCEPTION 'patient_connect_doctor: a primary doctor is already linked'
            USING ERRCODE = '23505', CONSTRAINT = 'patient_primary_doctor_set';
    END IF;
    -- primary_doctor_id is admin-only (V18 trigger). Elevate for this single
    -- UPDATE, transaction-locally, and restore immediately.
    PERFORM set_config('app.current_role', 'admin', true);
    UPDATE patients SET primary_doctor_id = p_doctor_id WHERE id = v_pid;
    PERFORM set_config('app.current_role', 'patient', true);
    INSERT INTO doctor_patient_assignments (doctor_id, patient_id, assigned_by)
    VALUES (p_doctor_id, v_pid, v_uid)
    ON CONFLICT (doctor_id, patient_id) DO NOTHING;
EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('app.current_role', 'patient', true);
    RAISE;
END;
$$;

-- ── care_team_user_ids (V29) now requires an active caller (non-admin) ──────
CREATE OR REPLACE FUNCTION care_team_user_ids(p_patient_id UUID)
RETURNS TABLE (user_id UUID, role user_role)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_role TEXT := public.app_current_role();
    v_uid  UUID := public.app_current_user_id();
    v_ok   BOOLEAN := FALSE;
BEGIN
    IF v_role = 'admin' THEN
        v_ok := TRUE;
    ELSIF public.app_session_user_status() IS DISTINCT FROM 'active' THEN
        v_ok := FALSE;
    ELSIF v_role IN ('patient', 'caregiver') THEN
        v_ok := public.app_current_patient_id() IS NOT DISTINCT FROM p_patient_id;
    ELSIF v_role = 'doctor' THEN
        v_ok := EXISTS (SELECT 1 FROM patients p
                         WHERE p.id = p_patient_id AND p.primary_doctor_id = v_uid)
             OR EXISTS (SELECT 1 FROM doctor_patient_assignments a
                         WHERE a.patient_id = p_patient_id AND a.doctor_id = v_uid);
    END IF;
    IF NOT v_ok THEN
        RAISE EXCEPTION 'care_team_user_ids: not permitted' USING ERRCODE = '42501';
    END IF;
    RETURN QUERY
        SELECT u.id, u.role FROM users u
         WHERE u.status = 'active'
           AND (   (u.role IN ('patient', 'caregiver') AND u.linked_patient_id = p_patient_id)
                OR (u.role = 'doctor' AND (
                        u.id IN (SELECT p.primary_doctor_id FROM patients p
                                  WHERE p.id = p_patient_id AND p.primary_doctor_id IS NOT NULL)
                     OR u.id IN (SELECT a.doctor_id FROM doctor_patient_assignments a
                                  WHERE a.patient_id = p_patient_id))))
         ORDER BY u.id;
END;
$$;

DO $$
DECLARE
    f TEXT;
BEGIN
    FOREACH f IN ARRAY ARRAY[
        'auth_signup_user(uuid, user_role, text, citext, text)',
        'onboarding_my_status()',
        'onboarding_list_hospitals()',
        'doctor_submit_profile(text, uuid, text)',
        'onboarding_reapply()',
        'admin_list_review_queue(user_status)',
        'admin_review_user(uuid, text, text)',
        'patient_search_doctors(text)',
        'patient_connect_doctor(uuid)',
        'care_team_user_ids(uuid)'
    ] LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO ${app_db_role}', f);
    END LOOP;
END
$$;
