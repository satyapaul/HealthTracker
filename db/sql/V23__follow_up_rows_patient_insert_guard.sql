-- =============================================================================
-- V23 — a patient/caregiver may only INSERT a DRAFT follow-up row with no
-- doctor-owned values (gap 1, fifth pass; closes the "Patient INSERT is still
-- unrestricted" finding left open by V19).
--
-- SECURITY-SENSITIVE (authorization/RLS): needs human sign-off. Decision made on
-- the user's behalf and approved as a default.
--
-- Problem: fur_patient_insert (V5) only checked role + patient_id. A patient could
-- INSERT a row directly as status 'reviewed' (or 'pending') with a made-up
-- doctor_prescribed_doses / reviewed_* / corrected_* / submitted_at. V19 guards
-- UPDATE only.
--
-- Rule for app_current_role() IN ('patient','caregiver') on INSERT:
--   * patient_id = the caller's own patient (unchanged);
--   * status = 'draft';
--   * doctor_prescribed_doses, reviewed_at, reviewed_by, corrected_by,
--     corrected_at, correction_reason and submitted_at are all NULL.
-- Submitting still goes through the V19 draft -> pending UPDATE path.
--
-- Why a policy and not a trigger: an INSERT has no OLD row, so the RLS WITH CHECK
-- sees everything that needs checking. A violation raises SQLSTATE 42501 (RLS),
-- which the followup pg adapter's `guarded` maps to DbPermissionError -> 403.
-- The error carries the table name only, no row values.
--
-- Doctors still cannot insert (no doctor INSERT policy); admin (fur_admin_all) is
-- unchanged. V5 is not edited (ALTER POLICY).
-- =============================================================================
ALTER POLICY fur_patient_insert ON follow_up_rows
    WITH CHECK (
        app_current_role() IN ('patient', 'caregiver')
        AND patient_id = app_current_patient_id()
        AND status = 'draft'
        AND doctor_prescribed_doses IS NULL
        AND reviewed_at IS NULL
        AND reviewed_by IS NULL
        AND corrected_by IS NULL
        AND corrected_at IS NULL
        AND correction_reason IS NULL
        AND submitted_at IS NULL
    );
