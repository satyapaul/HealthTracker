-- =============================================================================
-- V19 — a patient/caregiver may only edit patient-entered fields of their own
-- DRAFT follow-up row and may only submit it (draft -> pending)
-- (open item B, fourth pass).
--
-- SECURITY-SENSITIVE (authorization/RLS): needs human sign-off. Decision made on
-- the user's behalf and approved as a default.
--
-- Problem: fur_patient_update (V5) only required patient_id = own patient in its
-- WITH CHECK. A patient could therefore set status to any value (e.g. 'reviewed'
-- on their own draft), and could write doctor-owned columns
-- (doctor_prescribed_doses, reviewed_*, corrected_*).
--
-- Rule for app_current_role() IN ('patient','caregiver') on UPDATE:
--   * patient-entered fields stay editable on a draft: pp_date, lab_values,
--     drug_levels, patient_reported_doses, weight_kg, notes,
--     engagement_hospital_id, engagement_hospital_name;
--   * status may stay 'draft' or move draft -> pending (submit), nothing else;
--   * submitted_at may change only on that transition, and must then be set;
--   * id, patient_id, created_at, doctor_prescribed_doses, reviewed_at,
--     reviewed_by, corrected_by, corrected_at, correction_reason are immutable.
-- Violations raise SQLSTATE 42501 with a fixed, value-free message and
-- CONSTRAINT = 'follow_up_rows_patient_update_guard' (no PHI in the error).
--
-- Why a trigger: an RLS WITH CHECK only sees the NEW row, never OLD, so it cannot
-- express "status may only move draft -> pending" or "column X unchanged". The
-- trigger sees both. Defense in depth: fur_patient_update WITH CHECK is also
-- tightened to status IN ('draft','pending') (ALTER POLICY; V5 is not edited).
--
-- Notes:
--   * Only patient/caregiver sessions are restricted. Admin (fur_admin_all) and
--     doctor (fur_doctor_update, open item C) behavior is unchanged here.
--   * SECURITY INVOKER, search_path pinned, no new grants.
--   * Trigger name sorts before trg_follow_up_rows_updated_at, so it runs first.
--   * Not covered here: INSERT by a patient (see findings doc, new open point).
-- =============================================================================
CREATE OR REPLACE FUNCTION follow_up_rows_patient_update_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    v_transition BOOLEAN;
BEGIN
    IF public.app_current_role() IS NULL
       OR public.app_current_role() NOT IN ('patient', 'caregiver') THEN
        RETURN NEW;
    END IF;

    v_transition := OLD.status = 'draft' AND NEW.status = 'pending';

    IF OLD.status IS DISTINCT FROM 'draft'
       OR (NEW.status IS DISTINCT FROM OLD.status AND NOT v_transition)
       OR NEW.id IS DISTINCT FROM OLD.id
       OR NEW.patient_id IS DISTINCT FROM OLD.patient_id
       OR NEW.created_at IS DISTINCT FROM OLD.created_at
       OR NEW.doctor_prescribed_doses IS DISTINCT FROM OLD.doctor_prescribed_doses
       OR NEW.reviewed_at IS DISTINCT FROM OLD.reviewed_at
       OR NEW.reviewed_by IS DISTINCT FROM OLD.reviewed_by
       OR NEW.corrected_by IS DISTINCT FROM OLD.corrected_by
       OR NEW.corrected_at IS DISTINCT FROM OLD.corrected_at
       OR NEW.correction_reason IS DISTINCT FROM OLD.correction_reason
       OR (NEW.submitted_at IS DISTINCT FROM OLD.submitted_at AND NOT v_transition)
       OR (v_transition AND NEW.submitted_at IS NULL) THEN
        RAISE EXCEPTION 'a patient may only edit patient-entered fields of a draft row and submit it'
            USING ERRCODE = '42501',
                  CONSTRAINT = 'follow_up_rows_patient_update_guard';
    END IF;
    RETURN NEW;
END;
$$;
COMMENT ON FUNCTION follow_up_rows_patient_update_guard() IS
    'V19: patient/caregiver UPDATE on follow_up_rows limited to patient-entered fields of a draft plus draft->pending submit (SQLSTATE 42501).';

CREATE TRIGGER trg_follow_up_rows_patient_guard
    BEFORE UPDATE ON follow_up_rows
    FOR EACH ROW EXECUTE FUNCTION follow_up_rows_patient_update_guard();

ALTER POLICY fur_patient_update ON follow_up_rows
    WITH CHECK (
        app_current_role() IN ('patient', 'caregiver')
        AND patient_id = app_current_patient_id()
        AND status IN ('draft', 'pending')
    );
