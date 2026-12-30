-- =============================================================================
-- V25 — an assigned doctor may AMEND doctor_prescribed_doses on a reviewed row.
--
-- SECURITY-SENSITIVE (authorization/RLS): needs human sign-off. Decision made on
-- the user's behalf as a default (Stage 1 plan, M1).
--
-- Problem: V20 locks the review columns after the pending -> reviewed transition,
-- so a doctor could never correct a prescription once the row was reviewed.
--
-- Rule (replaces the V20 function body; the V20 trigger is unchanged): for
-- app_current_role() = 'doctor', on a row that is 'reviewed' before and after the
-- UPDATE, doctor_prescribed_doses may change PROVIDED nothing else changes
-- (status, reviewed_at, reviewed_by, labs, hospital columns, ... all stay locked
-- by the V20 checks). The trigger cannot see sibling statements, so the API must
-- append the matching dose_changes rows (append-only audit) in the SAME
-- transaction; the dose service does (PUT /followup/rows/{id}/prescription).
-- Violations keep SQLSTATE 42501 / CONSTRAINT follow_up_rows_doctor_update_guard.
--
-- Rejected alternative: a separate prescription_amendments table (a second source
-- of truth for "current doses" every reader would have to join).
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
    v_amend      BOOLEAN;
BEGIN
    IF public.app_current_role() IS DISTINCT FROM 'doctor' THEN
        RETURN NEW;
    END IF;
    v_review     := OLD.status = 'pending' AND NEW.status = 'reviewed';
    -- V25: prescription amendment = reviewed -> reviewed with ONLY the prescribed doses changed
    -- (reviewed_at / reviewed_by / status untouched). Every other column stays locked by the
    -- checks below.
    v_amend      := OLD.status = 'reviewed' AND NEW.status = 'reviewed'
                 AND NEW.doctor_prescribed_doses IS DISTINCT FROM OLD.doctor_prescribed_doses
                 AND NEW.reviewed_at IS NOT DISTINCT FROM OLD.reviewed_at
                 AND NEW.reviewed_by IS NOT DISTINCT FROM OLD.reviewed_by;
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
       -- review columns: only in the pending -> reviewed transition (as the session user)
       -- or, for the prescribed doses alone, in a reviewed -> reviewed amendment (V25)
       OR (v_review_chg AND NOT v_review AND NOT v_amend)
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
    'V20/V25: doctor UPDATE on follow_up_rows limited to the pending->reviewed review columns, a reviewed->reviewed doses-only amendment, and the audited hospital-correction columns (SQLSTATE 42501).';
