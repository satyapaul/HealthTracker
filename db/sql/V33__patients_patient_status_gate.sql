-- =============================================================================
-- V33: close the patients-table gap left by V31's doctor-only gate.
--
-- V31 gated PHI tables for every non-active user, but on `patients` only for the
-- doctor role. A disabled (or pending_verification) patient/caregiver therefore
-- still read and wrote their own patients row. This adds a RESTRICTIVE policy:
-- patient/caregiver sessions need a users.status of active, pending_review or
-- rejected. pending_review and rejected keep own-chart access on purpose
-- (self-onboarding header edit, V31 trigger relaxation). Admin and doctor
-- sessions are untouched here (the doctor gate stays in V31).
-- V31 is not edited; this is additive. Same pattern: SECURITY DEFINER helper
-- already granted in V31 (app_session_user_status).
-- =============================================================================
CREATE POLICY patients_patient_status_gate ON patients AS RESTRICTIVE FOR ALL TO ${app_db_role}
    USING (public.app_current_role() NOT IN ('patient', 'caregiver')
           OR (SELECT app_session_user_status()) IN ('active', 'pending_review', 'rejected'))
    WITH CHECK (public.app_current_role() NOT IN ('patient', 'caregiver')
                OR (SELECT app_session_user_status()) IN ('active', 'pending_review', 'rejected'));
