-- =============================================================================
-- V14 — Patient/caregiver may read the affiliations of THEIR primary doctor.
--
-- SECURITY-SENSITIVE (RLS): needs human sign-off.
--
-- Why: the engagement-hospital rule (spec §7.2.1) is "Virtual Hospital, or an
-- active affiliation of the patient's primary doctor". It is evaluated during
-- the PATIENT's own create/edit request, but V8 only lets doctors (own rows) and
-- admins read hospital_doctor_affiliations, so a patient session could never see
-- the primary doctor's affiliations and every non-Virtual hospital was rejected.
--
-- Scope: SELECT only, and only the rows whose doctor_id is the primary doctor
-- of the caller's own patient chart. No grant change (V8 already grants the
-- app role table access; RLS is what narrows it). No write path is opened.
-- =============================================================================
CREATE POLICY hda_patient_select ON hospital_doctor_affiliations
    FOR SELECT TO ${app_db_role}
    USING (
        app_current_role() IN ('patient', 'caregiver')
        AND doctor_id = (
            SELECT p.primary_doctor_id
            FROM   patients p
            WHERE  p.id = app_current_patient_id()
        )
    );
