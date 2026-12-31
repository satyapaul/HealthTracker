-- =============================================================================
-- V36 — a doctor changing doctor_prescribed_doses must append dose_changes.
--
-- SECURITY-SENSITIVE (auditability / authorization): needs human sign-off.
--
-- Problem: V25 lets a doctor amend doctor_prescribed_doses, but a trigger cannot
-- see sibling statements, so the dose_changes audit row was only a convention of
-- the API. A raw UPDATE by a doctor session could change a prescription with no
-- audit history (the V25 residual gap).
--
-- Rule: DEFERRABLE INITIALLY DEFERRED constraint trigger, so it runs at COMMIT
-- when all of the transaction's statements are visible. For app_current_role() =
-- 'doctor', for every dose key in NEW.doctor_prescribed_doses whose value differs
-- from its baseline, a dose_changes row must exist for that follow-up row with
-- that field_name and new_value, changed_by = app_current_user_id() and
-- xmin = the CURRENT transaction. xmin (not changed_at) is used because changed_at
-- is supplied by the API and can be backdated. Violation: SQLSTATE 42501,
-- CONSTRAINT follow_up_rows_dose_history_required.
--
-- Baseline per key = the previous prescribed value, else the patient-reported
-- value. This mirrors diffDoses() in the dose service, so the review path still
-- passes: pending -> reviewed where the doctor prescribes exactly what the
-- patient reported inserts no dose_changes row and needs none; any key that
-- differs already has one inserted in the same transaction (insertDoseChange runs
-- before markReviewed / amendPrescription). The check runs as the caller (no
-- SECURITY DEFINER); dc_doctor_select lets a doctor read the rows they inserted.
-- Admin and other roles are unaffected (admin edits stay under their own policy).
-- =============================================================================
CREATE OR REPLACE FUNCTION follow_up_rows_dose_history_check()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    v_key      TEXT;
    v_new      TEXT;
    v_baseline TEXT;
BEGIN
    IF public.app_current_role() IS DISTINCT FROM 'doctor'
       OR NEW.doctor_prescribed_doses IS NOT DISTINCT FROM OLD.doctor_prescribed_doses
       OR NEW.doctor_prescribed_doses IS NULL THEN
        RETURN NULL;
    END IF;
    FOR v_key, v_new IN
        SELECT k.key, k.value FROM jsonb_each_text(NEW.doctor_prescribed_doses) AS k
    LOOP
        v_baseline := COALESCE(OLD.doctor_prescribed_doses ->> v_key,
                               NEW.patient_reported_doses ->> v_key);
        IF v_new IS DISTINCT FROM v_baseline AND NOT EXISTS (
               SELECT 1 FROM dose_changes dc
                WHERE dc.follow_up_row_id = NEW.id
                  AND dc.field_name = v_key
                  AND dc.new_value = v_new
                  AND dc.changed_by = public.app_current_user_id()
                  AND dc.xmin = (pg_current_xact_id()::text)::xid) THEN
            RAISE EXCEPTION 'a prescription change requires a dose_changes history row in the same transaction'
                USING ERRCODE = '42501',
                      CONSTRAINT = 'follow_up_rows_dose_history_required';
        END IF;
    END LOOP;
    RETURN NULL;
END;
$$;
COMMENT ON FUNCTION follow_up_rows_dose_history_check() IS
    'V36: at commit, a doctor change to doctor_prescribed_doses needs a matching dose_changes row (same transaction, own user) per changed key (SQLSTATE 42501).';
CREATE CONSTRAINT TRIGGER follow_up_rows_dose_history_required
    AFTER UPDATE OF doctor_prescribed_doses ON follow_up_rows
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW
    EXECUTE FUNCTION follow_up_rows_dose_history_check();
