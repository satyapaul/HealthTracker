-- =============================================================================
-- V20 — an assigned doctor may change ONLY the review columns and the
-- hospital-correction columns of a follow-up row (open item C, fourth pass).
--
-- SECURITY-SENSITIVE (authorization/RLS): needs human sign-off. Decision made on
-- the user's behalf and approved as a default.
--
-- Problem: fur_doctor_update (V6) scopes WHICH rows a doctor may update (assigned
-- patients) but not WHICH COLUMNS. An assigned doctor could rewrite patient-entered
-- data (lab_values, drug_levels, patient_reported_doses, weight_kg, notes, pp_date),
-- move a row to another assigned patient (patient_id), or forge submitted_at /
-- created_at.
--
-- Rule for app_current_role() = 'doctor' on UPDATE:
--   * immutable: id, patient_id, pp_date, lab_values, drug_levels,
--     patient_reported_doses, weight_kg, notes, submitted_at, created_at;
--   * review columns (doctor_prescribed_doses, status, reviewed_at, reviewed_by)
--     change ONLY together in the transition pending -> reviewed, and that
--     transition requires reviewed_at set and reviewed_by = the session user.
--     No other status change is allowed (no reviewed -> pending, no draft -> *);
--   * hospital-correction columns (engagement_hospital_id, engagement_hospital_name,
--     corrected_by, corrected_at, correction_reason) change ONLY together with a
--     hospital change; such a change requires corrected_by = the session user,
--     corrected_at set and a non-blank correction_reason. A hospital change
--     without those, or corrected_* changed without a hospital change, is refused.
-- Violations raise SQLSTATE 42501 with a fixed, value-free message and
-- CONSTRAINT = 'follow_up_rows_doctor_update_guard' (no PHI in the error).
--
-- Why a trigger: an RLS WITH CHECK sees only the NEW row, never OLD (same reason
-- as V19). The trigger sees both.
--
-- Notes:
--   * Only doctor sessions are restricted. Admin (fur_admin_all) and
--     patient/caregiver (V19) behavior is unchanged.
--   * SECURITY INVOKER, search_path pinned, no new grants. fur_doctor_update is
--     unchanged (row scope).
--   * Trigger name sorts before trg_follow_up_rows_patient_guard and
--     trg_follow_up_rows_updated_at, so it runs first.
-- =============================================================================
CREATE OR REPLACE FUNCTION follow_up_rows_doctor_update_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    v_review     BOOLEAN;
    v_hospital   BOOLEAN;
    v_review_chg BOOLEAN;
    v_corr_chg   BOOLEAN;
BEGIN
    IF public.app_current_role() IS DISTINCT FROM 'doctor' THEN
        RETURN NEW;
    END IF;
    v_review     := OLD.status = 'pending' AND NEW.status = 'reviewed';
    v_hospital   := NEW.engagement_hospital_id IS DISTINCT FROM OLD.engagement_hospital_id
                 OR NEW.engagement_hospital_name IS DISTINCT FROM OLD.engagement_hospital_name;
    v_review_chg := NEW.status IS DISTINCT FROM OLD.status
                 OR NEW.doctor_prescribed_doses IS DISTINCT FROM OLD.doctor_prescribed_doses
                 OR NEW.reviewed_at IS DISTINCT FROM OLD.reviewed_at
                 OR NEW.reviewed_by IS DISTINCT FROM OLD.reviewed_by;
    v_corr_chg   := NEW.corrected_by IS DISTINCT FROM OLD.corrected_by
                 OR NEW.corrected_at IS DISTINCT FROM OLD.corrected_at
                 OR NEW.correction_reason IS DISTINCT FROM OLD.correction_reason;
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.patient_id IS DISTINCT FROM OLD.patient_id
       OR NEW.pp_date IS DISTINCT FROM OLD.pp_date
       OR NEW.lab_values IS DISTINCT FROM OLD.lab_values
       OR NEW.drug_levels IS DISTINCT FROM OLD.drug_levels
       OR NEW.patient_reported_doses IS DISTINCT FROM OLD.patient_reported_doses
       OR NEW.weight_kg IS DISTINCT FROM OLD.weight_kg
       OR NEW.notes IS DISTINCT FROM OLD.notes
       OR NEW.submitted_at IS DISTINCT FROM OLD.submitted_at
       OR NEW.created_at IS DISTINCT FROM OLD.created_at
       -- review columns: only in the pending -> reviewed transition, as the session user
       OR (v_review_chg AND NOT v_review)
       OR (v_review AND (NEW.reviewed_at IS NULL
                         OR NEW.reviewed_by IS DISTINCT FROM public.app_current_user_id()))
       -- correction columns: only with a hospital change, as the session user, with a reason
       OR (v_corr_chg AND NOT v_hospital)
       OR (v_hospital AND (NEW.corrected_by IS DISTINCT FROM public.app_current_user_id()
                           OR NEW.corrected_at IS NULL
                           OR NEW.corrected_at IS NOT DISTINCT FROM OLD.corrected_at
                           OR NEW.correction_reason IS NULL
                           OR btrim(NEW.correction_reason) = '')) THEN
        RAISE EXCEPTION 'a doctor may only change the review columns and, with a correction reason, the engagement hospital'
            USING ERRCODE = '42501',
                  CONSTRAINT = 'follow_up_rows_doctor_update_guard';
    END IF;
    RETURN NEW;
END;
$$;
COMMENT ON FUNCTION follow_up_rows_doctor_update_guard() IS
    'V20: doctor UPDATE on follow_up_rows limited to the pending->reviewed review columns and the audited hospital-correction columns (SQLSTATE 42501).';
CREATE TRIGGER trg_follow_up_rows_doctor_guard
    BEFORE UPDATE ON follow_up_rows
    FOR EACH ROW EXECUTE FUNCTION follow_up_rows_doctor_update_guard();
