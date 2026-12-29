-- =============================================================================
-- V18 — patients.primary_doctor_id / procedure_hospital_id are admin-only
-- (open item A, fourth pass).
--
-- SECURITY-SENSITIVE (authorization/RLS): needs human sign-off. Decision made on
-- the user's behalf and approved as a default.
--
-- Problem: patients_patient_update (V4) lets a patient update any column of
-- their own row, so a patient could reassign their own primary doctor (which
-- widens doctor visibility via V6/V11/V14/V15 predicates) or change the
-- procedure hospital.
--
-- Why a trigger: the app role is shared by patients, doctors and admins, so a
-- column-level GRANT would also block admins. An RLS WITH CHECK only sees the
-- NEW row, never the old one, so it cannot detect a change.
--
-- Rule: a BEFORE UPDATE trigger rejects any change (IS DISTINCT FROM) to
-- primary_doctor_id or procedure_hospital_id unless app_current_role() = 'admin'.
-- An UPDATE that re-sends the same value is not a change and succeeds. Rejection
-- raises SQLSTATE 42501 (insufficient_privilege) with a fixed, value-free message
-- and CONSTRAINT = 'patients_admin_only_columns' (no PHI in the error).
--
-- Notes:
--   * SECURITY INVOKER (no definer needed); search_path pinned.
--   * INSERT is unaffected (only admins can insert; patients_admin_all).
--   * Any session without app.current_role = 'admin' is rejected, including a
--     superuser/ops session; maintenance must set the admin session context.
--   * No FK action updates these columns (both FKs are ON DELETE RESTRICT).
--   * No new grants, so no ${app_db_role} grant statements are needed.
-- =============================================================================
CREATE OR REPLACE FUNCTION patients_guard_admin_only_columns()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    IF (NEW.primary_doctor_id IS DISTINCT FROM OLD.primary_doctor_id
        OR NEW.procedure_hospital_id IS DISTINCT FROM OLD.procedure_hospital_id)
       AND public.app_current_role() IS DISTINCT FROM 'admin' THEN
        RAISE EXCEPTION 'primary_doctor_id and procedure_hospital_id can only be changed by an admin'
            USING ERRCODE = '42501',
                  CONSTRAINT = 'patients_admin_only_columns';
    END IF;
    RETURN NEW;
END;
$$;

COMMENT ON FUNCTION patients_guard_admin_only_columns() IS
    'V18: rejects changes to patients.primary_doctor_id / procedure_hospital_id unless app_current_role() = admin (SQLSTATE 42501).';

CREATE TRIGGER trg_patients_admin_only_columns
    BEFORE UPDATE OF primary_doctor_id, procedure_hospital_id ON patients
    FOR EACH ROW EXECUTE FUNCTION patients_guard_admin_only_columns();
