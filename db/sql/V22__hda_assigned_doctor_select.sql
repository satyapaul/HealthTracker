-- =============================================================================
-- V22 — An assigned doctor may read the ACTIVE affiliations of a patient's
-- primary doctor (open item E).
--
-- SECURITY-SENSITIVE (RLS): needs human sign-off.
--
-- Why: the hospital picker (GET /hospitals?forPatient=) for an assigned
-- NON-primary doctor must return Virtual + the primary doctor's active
-- affiliations. V8 hda_doctor_select only shows a doctor their own rows, so such
-- a doctor got Virtual only (the in-memory fake already returned both).
--
-- Scope: SELECT only; doctor role only; only rows with status = 'active' whose
-- doctor_id is the primary_doctor_id of a patient the caller is assigned to in
-- doctor_patient_assignments. primary_doctor_id is admin-only since V18, so it
-- cannot be used to widen visibility. An unassigned doctor sees nothing extra.
-- No grant change; no write path is opened. The join reads patients under the
-- caller's own RLS (assigned patients only), and neither patients nor
-- doctor_patient_assignments policies reference this table (no recursion).
-- =============================================================================
CREATE POLICY hda_assigned_doctor_select ON hospital_doctor_affiliations
    FOR SELECT TO ${app_db_role}
    USING (
        app_current_role() = 'doctor'
        AND status = 'active'
        AND EXISTS (
            SELECT 1
            FROM   doctor_patient_assignments a
            JOIN   patients p ON p.id = a.patient_id
            WHERE  a.doctor_id = app_current_user_id()
              AND  p.primary_doctor_id = hospital_doctor_affiliations.doctor_id
        )
    );
