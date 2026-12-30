-- =============================================================================
-- V28 — admin onboarding SECURITY DEFINER functions (Stage 1).
--
-- SECURITY-SENSITIVE (authorization/RLS): needs human sign-off.
--
-- Problem: V17 put users/auth_identities behind FORCE RLS with SELECT-self only for
-- the app role, so even an admin session cannot create a doctor account or link a
-- patient's login. These functions are the narrow, admin-only way to do that.
-- Pattern of V17: SECURITY DEFINER, search_path pinned (pg_temp last), EXECUTE
-- revoked from PUBLIC and granted to the app role only. Each function refuses
-- unless app_current_role() = 'admin' (SQLSTATE 42501), so the grant to the app
-- role does not let patients/doctors call them successfully.
--
--   admin_create_user(id, role, display_name, email, phone)
--       role must be doctor or admin. Creates an active user; when a phone is
--       given, also an sms auth identity (provider_subject = phone) so the person
--       can sign in by OTP.
--   admin_link_patient_user(user_id, patient_id, display_name, phone)
--       creates the active patient login for an existing chart: users row with
--       linked_patient_id, plus the sms auth identity (provider_subject = phone).
--       display_name is a parameter so the function does not read patients.
--   admin_assign_doctor(doctor_id, patient_id)
--       inserts a doctor_patient_assignments row (assigned_by = session admin).
--       The doctor must exist with role doctor.
-- =============================================================================
-- Owner policy so the definer can insert under FORCE RLS (as V17 does for auth tables).
CREATE POLICY dpa_owner_all ON doctor_patient_assignments
    FOR ALL TO current_user USING (true) WITH CHECK (true);
CREATE FUNCTION admin_create_user(p_id UUID, p_role user_role, p_display_name TEXT,
                                  p_email CITEXT, p_phone_number TEXT)
RETURNS TABLE (id UUID, role user_role, display_name TEXT, email CITEXT,
               phone_number TEXT, status user_status, linked_patient_id UUID)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF public.app_current_role() IS DISTINCT FROM 'admin' THEN
        RAISE EXCEPTION 'admin_create_user: admin only' USING ERRCODE = '42501';
    END IF;
    IF p_role NOT IN ('doctor', 'admin') THEN
        RAISE EXCEPTION 'admin_create_user: role must be doctor or admin'
            USING ERRCODE = '22023';
    END IF;
    INSERT INTO users (id, role, display_name, email, phone_number, status)
    VALUES (p_id, p_role, p_display_name, p_email, p_phone_number, 'active');
    IF p_phone_number IS NOT NULL THEN
        INSERT INTO auth_identities (user_id, provider, provider_subject)
        VALUES (p_id, 'sms', p_phone_number);
    END IF;
    RETURN QUERY
        SELECT u.id, u.role, u.display_name, u.email, u.phone_number, u.status,
               u.linked_patient_id
          FROM users u WHERE u.id = p_id;
END;
$$;
CREATE FUNCTION admin_link_patient_user(p_user_id UUID, p_patient_id UUID,
                                        p_display_name TEXT, p_phone_number TEXT)
RETURNS TABLE (id UUID, role user_role, display_name TEXT, email CITEXT,
               phone_number TEXT, status user_status, linked_patient_id UUID)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF public.app_current_role() IS DISTINCT FROM 'admin' THEN
        RAISE EXCEPTION 'admin_link_patient_user: admin only' USING ERRCODE = '42501';
    END IF;
    IF p_phone_number IS NULL OR btrim(p_phone_number) = '' THEN
        RAISE EXCEPTION 'admin_link_patient_user: phone is required' USING ERRCODE = '22023';
    END IF;
    INSERT INTO users (id, role, display_name, phone_number, status, linked_patient_id)
    VALUES (p_user_id, 'patient', p_display_name, p_phone_number, 'active', p_patient_id);
    INSERT INTO auth_identities (user_id, provider, provider_subject)
    VALUES (p_user_id, 'sms', p_phone_number);
    RETURN QUERY
        SELECT u.id, u.role, u.display_name, u.email, u.phone_number, u.status,
               u.linked_patient_id
          FROM users u WHERE u.id = p_user_id;
END;
$$;
CREATE FUNCTION admin_assign_doctor(p_doctor_id UUID, p_patient_id UUID)
RETURNS VOID
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF public.app_current_role() IS DISTINCT FROM 'admin' THEN
        RAISE EXCEPTION 'admin_assign_doctor: admin only' USING ERRCODE = '42501';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM users u WHERE u.id = p_doctor_id AND u.role = 'doctor') THEN
        RAISE EXCEPTION 'admin_assign_doctor: not a doctor' USING ERRCODE = '22023';
    END IF;
    INSERT INTO doctor_patient_assignments (doctor_id, patient_id, assigned_by)
    VALUES (p_doctor_id, p_patient_id, public.app_current_user_id());
END;
$$;
DO $$
DECLARE
    f TEXT;
BEGIN
    FOREACH f IN ARRAY ARRAY[
        'admin_create_user(uuid, user_role, text, citext, text)',
        'admin_link_patient_user(uuid, uuid, text, text)',
        'admin_assign_doctor(uuid, uuid)'
    ] LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO ${app_db_role}', f);
    END LOOP;
END
$$;
