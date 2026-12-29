-- =============================================================================
-- V21 — an assigned doctor sees only NON-DRAFT follow-up rows (open item D,
-- fourth pass).
--
-- SECURITY-SENSITIVE (authorization/RLS): needs human sign-off. Decision made on
-- the user's behalf and approved as a default.
--
-- Problem: fur_doctor_select (V6) showed every row of an assigned patient to the
-- doctor, including DRAFT rows the patient is still editing and has not shared.
--
-- Rule: for app_current_role() = 'doctor', follow_up_rows are visible and
-- updatable only when status IN ('pending','reviewed'). A draft behaves as if it
-- did not exist for the doctor (SELECT returns nothing, UPDATE matches 0 rows,
-- FOR UPDATE finds nothing). fur_doctor_update is tightened the same way (USING
-- and WITH CHECK) as defense in depth, so the write path does not depend on the
-- SELECT policy being applied. Tables whose doctor policies resolve through
-- follow_up_rows (attachments, dose_changes, doctor_responses, ...) inherit the
-- rule because their sub-selects run under RLS as the app role.
--
-- Unchanged: patient/caregiver policies (V5/V19), admin (fur_admin_all, sees
-- everything), the V20 doctor column guard, and the V6 assignment join.
-- Policies are changed with ALTER POLICY; V5/V6 are untouched.
-- =============================================================================
ALTER POLICY fur_doctor_select ON follow_up_rows
    USING (
        app_current_role() = 'doctor'
        AND status IN ('pending', 'reviewed')
        AND patient_id IN (
            SELECT patient_id FROM doctor_patient_assignments
            WHERE  doctor_id = app_current_user_id()
        )
    );

ALTER POLICY fur_doctor_update ON follow_up_rows
    USING (
        app_current_role() = 'doctor'
        AND status IN ('pending', 'reviewed')
        AND patient_id IN (
            SELECT patient_id FROM doctor_patient_assignments
            WHERE  doctor_id = app_current_user_id()
        )
    )
    WITH CHECK (
        app_current_role() = 'doctor'
        AND status IN ('pending', 'reviewed')
        AND patient_id IN (
            SELECT patient_id FROM doctor_patient_assignments
            WHERE  doctor_id = app_current_user_id()
        )
    );
