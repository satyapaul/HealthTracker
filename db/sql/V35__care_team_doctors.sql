-- =============================================================================
-- V35 — care_team_doctors(patient_id): doctor names + hospital for a care team.
--
-- SECURITY-SENSITIVE (authorization/RLS): needs human sign-off.
--
-- Problem: GET /patients/{id}/care-team returned bare doctor ids because users is
-- self-read only (V17), so the Care Team page could not show who the doctors are.
--
-- Pattern of V29 care_team_user_ids / V32 patient_search_doctors: SECURITY DEFINER,
-- search_path pinned (pg_temp last), EXECUTE revoked from PUBLIC and granted to the
-- app role, authorization INSIDE the function (SQLSTATE 42501).
--
--   Caller must be an ACTIVE session user and one of:
--     * admin;
--     * patient/caregiver whose app.current_patient_id = p_patient_id;
--     * a doctor who is that patient's primary doctor or an assigned doctor.
--   Returns only: doctor_id, display_name, is_primary, hospital_id, hospital_name
--   (no email / phone). hospital = the doctor's primary active affiliation, else
--   the alphabetically first active one, else NULL. Only active doctors are listed.
-- =============================================================================
CREATE FUNCTION care_team_doctors(p_patient_id UUID)
RETURNS TABLE (doctor_id UUID, display_name TEXT, is_primary BOOLEAN,
               hospital_id UUID, hospital_name TEXT)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_role TEXT := public.app_current_role();
    v_uid  UUID := public.app_current_user_id();
    v_ok   BOOLEAN := FALSE;
BEGIN
    IF public.app_session_user_status() IS DISTINCT FROM 'active' THEN
        RAISE EXCEPTION 'care_team_doctors: not permitted' USING ERRCODE = '42501';
    END IF;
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
        RAISE EXCEPTION 'care_team_doctors: not permitted' USING ERRCODE = '42501';
    END IF;
    RETURN QUERY
        SELECT u.id, u.display_name,
               (u.id = (SELECT p.primary_doctor_id FROM patients p WHERE p.id = p_patient_id)),
               h.hospital_id, h.hospital_name
          FROM users u
          LEFT JOIN LATERAL (
                SELECT a.hospital_id, hh.hospital_name
                  FROM hospital_doctor_affiliations a
                  JOIN hospitals hh ON hh.id = a.hospital_id AND hh.status = 'active'
                 WHERE a.doctor_id = u.id AND a.status = 'active'
                 ORDER BY a.is_primary DESC, hh.hospital_name, a.hospital_id
                 LIMIT 1) h ON TRUE
         WHERE u.role = 'doctor' AND u.status = 'active'
           AND (   u.id IN (SELECT p.primary_doctor_id FROM patients p
                             WHERE p.id = p_patient_id AND p.primary_doctor_id IS NOT NULL)
                OR u.id IN (SELECT a.doctor_id FROM doctor_patient_assignments a
                             WHERE a.patient_id = p_patient_id))
         ORDER BY 3 DESC, u.display_name, u.id;
END;
$$;
REVOKE ALL ON FUNCTION care_team_doctors(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION care_team_doctors(uuid) TO ${app_db_role};
