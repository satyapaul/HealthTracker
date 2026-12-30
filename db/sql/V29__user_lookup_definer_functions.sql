-- =============================================================================
-- V29 — narrow user-lookup SECURITY DEFINER functions (Stage 1, FEAT-002).
--
-- SECURITY-SENSITIVE (authorization/RLS): needs human sign-off.
--
-- Problem: since V17 the app role can SELECT only its OWN users row. Three real
-- flows need to resolve OTHER users and cannot:
--   * admin affiliation endpoint: "is this user a doctor?", and the admin doctor
--     directory (GET /admin/doctors);
--   * chat push / notification fan-out: which user accounts belong to a patient's
--     care team (the patient's login plus the primary and assigned doctors).
-- These functions expose exactly that, nothing else (no email/phone except the
-- admin doctor list, which is admin-only). Pattern of V17/V28: SECURITY DEFINER,
-- search_path pinned (pg_temp last), EXECUTE revoked from PUBLIC and granted to
-- the app role, with the authorization check INSIDE the function (42501).
--
--   admin_get_user_role(user_id)        admin only; the user's role or NULL.
--   admin_list_doctors()                admin only; active doctors.
--   care_team_user_ids(patient_id)      caller must be admin, the patient's own
--                                       patient/caregiver session, or a doctor
--                                       who is the primary or an assigned doctor.
--                                       Returns (user_id, role) pairs only.
-- =============================================================================
CREATE FUNCTION admin_get_user_role(p_user_id UUID)
RETURNS user_role
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_role user_role;
BEGIN
    IF public.app_current_role() IS DISTINCT FROM 'admin' THEN
        RAISE EXCEPTION 'admin_get_user_role: admin only' USING ERRCODE = '42501';
    END IF;
    SELECT u.role INTO v_role FROM users u WHERE u.id = p_user_id;
    RETURN v_role;
END;
$$;

CREATE FUNCTION admin_list_doctors()
RETURNS TABLE (id UUID, display_name TEXT, email CITEXT, phone_number TEXT,
               status user_status, created_at TIMESTAMPTZ)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF public.app_current_role() IS DISTINCT FROM 'admin' THEN
        RAISE EXCEPTION 'admin_list_doctors: admin only' USING ERRCODE = '42501';
    END IF;
    RETURN QUERY
        SELECT u.id, u.display_name, u.email, u.phone_number, u.status, u.created_at
          FROM users u
         WHERE u.role = 'doctor'
         ORDER BY u.display_name, u.id;
END;
$$;

CREATE FUNCTION care_team_user_ids(p_patient_id UUID)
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
        'admin_get_user_role(uuid)',
        'admin_list_doctors()',
        'care_team_user_ids(uuid)'
    ] LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO ${app_db_role}', f);
    END LOOP;
END
$$;
