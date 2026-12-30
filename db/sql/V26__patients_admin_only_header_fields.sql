-- =============================================================================
-- V26 — patient clinical-identity header fields are admin-only (extends V18).
--
-- SECURITY-SENSITIVE (authorization/RLS): needs human sign-off. Decision made on
-- the user's behalf as a default (Stage 1 plan, M1).
--
-- Problem: patients_patient_update (V4) lets a patient update any column of their
-- own row, including the clinical identity/record data the doctor relies on.
--
-- Rule: a BEFORE UPDATE trigger rejects any change (IS DISTINCT FROM) to name,
-- max_id, age_years, sex, date_of_operation, diagnosis, histopathology and
-- anastomosis_type unless app_current_role() = 'admin'. Patients keep photo_url,
-- contact_email, phone_number, whatsapp_number, reminder_preferences,
-- reminder_opt_out and default_followup_hospital_id. Re-sending the same value is
-- not a change. SQLSTATE 42501, CONSTRAINT 'patients_admin_only_columns' (same
-- name as V18 so the API maps both identically), fixed value-free message.
--
-- SECURITY INVOKER, search_path pinned, no new grants. V18 trigger is untouched.
-- =============================================================================
CREATE OR REPLACE FUNCTION patients_guard_admin_only_header()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    IF (NEW.name IS DISTINCT FROM OLD.name
        OR NEW.max_id IS DISTINCT FROM OLD.max_id
        OR NEW.age_years IS DISTINCT FROM OLD.age_years
        OR NEW.sex IS DISTINCT FROM OLD.sex
        OR NEW.date_of_operation IS DISTINCT FROM OLD.date_of_operation
        OR NEW.diagnosis IS DISTINCT FROM OLD.diagnosis
        OR NEW.histopathology IS DISTINCT FROM OLD.histopathology
        OR NEW.anastomosis_type IS DISTINCT FROM OLD.anastomosis_type)
       AND public.app_current_role() IS DISTINCT FROM 'admin' THEN
        RAISE EXCEPTION 'the patient clinical header fields can only be changed by an admin'
            USING ERRCODE = '42501',
                  CONSTRAINT = 'patients_admin_only_columns';
    END IF;
    RETURN NEW;
END;
$$;
COMMENT ON FUNCTION patients_guard_admin_only_header() IS
    'V26: rejects changes to patients name/max_id/age_years/sex/date_of_operation/diagnosis/histopathology/anastomosis_type unless app_current_role() = admin (SQLSTATE 42501).';
CREATE TRIGGER trg_patients_admin_only_header
    BEFORE UPDATE OF name, max_id, age_years, sex, date_of_operation, diagnosis,
                     histopathology, anastomosis_type ON patients
    FOR EACH ROW EXECUTE FUNCTION patients_guard_admin_only_header();
