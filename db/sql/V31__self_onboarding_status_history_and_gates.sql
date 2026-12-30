-- =============================================================================
-- V31 — self-onboarding: status history, RLS activity gates, trigger relaxations.
--
-- SECURITY-SENSITIVE (authorization/RLS): needs human sign-off. Decisions made on
-- the user's behalf (plan D1-D4); see docs/security/data-layer-validation-findings.md.
--
--   1. user_status_history: append-only audit trail of every users.status change
--      (no FK to users so the trail survives user deletion). A rejection must carry
--      a non-blank reason (CHECK). UPDATE/DELETE/TRUNCATE are blocked by triggers,
--      which also fire for the superuser. The app role has no privileges on it;
--      only SECURITY DEFINER functions read it.
--   2. users trigger: writes the history row on INSERT and on a status change. The
--      reason is read from the transaction-local setting app.status_reason and
--      cleared after use.
--   3. app_session_user_status() / app_session_user_is_active(): the session
--      user's own status (fail-closed: no user row means not active).
--   4. RESTRICTIVE gate policies on every PHI table: a user that is not active
--      (pending_review, rejected, disabled, pending_verification) reads and writes
--      nothing. patients is gated for the doctor role only, because a pending or
--      rejected patient must still read and edit their own chart.
--   5. patients_guard_admin_only_header / _columns (V26/V18) are replaced: a
--      PATIENT may change the header fields and procedure_hospital_id only while
--      their own account is pending_review or rejected. primary_doctor_id stays
--      admin-only. SQLSTATE 42501 and CONSTRAINT patients_admin_only_columns are
--      unchanged.
--   6. Owner policies (as V17/V28) so SECURITY DEFINER functions in V32 can write
--      under FORCE RLS when the owner is not a superuser.
--   7. Baseline: one history row per existing user (from NULL to current status).
-- =============================================================================

-- ── 1. History table ────────────────────────────────────────────────────────
CREATE TABLE user_status_history (
    id            UUID        PRIMARY KEY DEFAULT uuid_generate_v4(),
    user_id       UUID        NOT NULL,
    from_status   user_status,
    to_status     user_status NOT NULL,
    actor_user_id UUID,
    actor_role    TEXT,
    reason        TEXT,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT user_status_history_reject_reason
        CHECK (to_status <> 'rejected' OR (reason IS NOT NULL AND btrim(reason) <> ''))
);
CREATE INDEX idx_ush_user_created ON user_status_history (user_id, created_at DESC);
ALTER TABLE user_status_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_status_history FORCE ROW LEVEL SECURITY;
CREATE POLICY user_status_history_owner_all ON user_status_history
    FOR ALL TO current_user USING (true) WITH CHECK (true);
REVOKE ALL ON user_status_history FROM PUBLIC;
REVOKE ALL ON user_status_history FROM ${app_db_role};

CREATE FUNCTION user_status_history_append_only()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    RAISE EXCEPTION 'user_status_history is append-only' USING ERRCODE = '42501',
        CONSTRAINT = 'user_status_history_append_only';
END;
$$;
CREATE TRIGGER trg_ush_no_update_delete
    BEFORE UPDATE OR DELETE ON user_status_history
    FOR EACH ROW EXECUTE FUNCTION user_status_history_append_only();
CREATE TRIGGER trg_ush_no_truncate
    BEFORE TRUNCATE ON user_status_history
    FOR EACH STATEMENT EXECUTE FUNCTION user_status_history_append_only();

-- ── 2. users status trigger ─────────────────────────────────────────────────
CREATE FUNCTION users_record_status_history()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_reason TEXT := NULLIF(current_setting('app.status_reason', true), '');
BEGIN
    INSERT INTO user_status_history
        (user_id, from_status, to_status, actor_user_id, actor_role, reason)
    VALUES (NEW.id,
            CASE WHEN TG_OP = 'UPDATE' THEN OLD.status ELSE NULL END,
            NEW.status,
            COALESCE(public.app_current_user_id(), NEW.id),
            COALESCE(public.app_current_role(), NEW.role::text),
            v_reason);
    PERFORM set_config('app.status_reason', '', true);
    RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION users_record_status_history() FROM PUBLIC;
CREATE TRIGGER trg_users_status_history_ins
    AFTER INSERT ON users
    FOR EACH ROW EXECUTE FUNCTION users_record_status_history();
CREATE TRIGGER trg_users_status_history_upd
    AFTER UPDATE OF status ON users
    FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status)
    EXECUTE FUNCTION users_record_status_history();

-- ── 3. Session status helpers ───────────────────────────────────────────────
CREATE FUNCTION app_session_user_status()
RETURNS TEXT
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT u.status::text FROM users u WHERE u.id = public.app_current_user_id()
$$;
CREATE FUNCTION app_session_user_is_active()
RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT COALESCE((SELECT u.status = 'active' FROM users u
                      WHERE u.id = public.app_current_user_id()), false)
$$;
DO $$
DECLARE
    f TEXT;
BEGIN
    FOREACH f IN ARRAY ARRAY['app_session_user_status()', 'app_session_user_is_active()'] LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO ${app_db_role}', f);
    END LOOP;
END
$$;

-- ── 4. Restrictive gate policies ────────────────────────────────────────────
DO $$
DECLARE
    t TEXT;
BEGIN
    FOREACH t IN ARRAY ARRAY['follow_up_rows', 'attachments', 'dose_changes',
                             'doctor_responses', 'milestones', 'reminder_schedules',
                             'chat_threads', 'chat_messages', 'chat_attachments'] LOOP
        EXECUTE format(
            'CREATE POLICY %I ON %I AS RESTRICTIVE FOR ALL TO ${app_db_role} '
            'USING ((SELECT app_session_user_is_active())) '
            'WITH CHECK ((SELECT app_session_user_is_active()))',
            t || '_active_gate', t);
    END LOOP;
END
$$;
CREATE POLICY patients_doctor_active_gate ON patients AS RESTRICTIVE FOR ALL TO ${app_db_role}
    USING (public.app_current_role() IS DISTINCT FROM 'doctor'
           OR (SELECT app_session_user_is_active()))
    WITH CHECK (public.app_current_role() IS DISTINCT FROM 'doctor'
                OR (SELECT app_session_user_is_active()));

-- ── 5. Trigger relaxations (CREATE OR REPLACE keeps the V18/V26 triggers) ───
CREATE OR REPLACE FUNCTION patients_guard_admin_only_header()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    IF (NEW.name IS DISTINCT FROM OLD.name
        OR NEW.max_id IS DISTINCT FROM OLD.max_id
        OR NEW.age_years IS DISTINCT FROM OLD.age_years
        OR NEW.sex IS DISTINCT FROM OLD.sex
        OR NEW.date_of_operation IS DISTINCT FROM OLD.date_of_operation
        OR NEW.diagnosis IS DISTINCT FROM OLD.diagnosis
        OR NEW.histopathology IS DISTINCT FROM OLD.histopathology
        OR NEW.anastomosis_type IS DISTINCT FROM OLD.anastomosis_type)
       AND public.app_current_role() IS DISTINCT FROM 'admin'
       AND NOT (public.app_current_role() = 'patient'
                AND public.app_session_user_status() IN ('pending_review', 'rejected')) THEN
        RAISE EXCEPTION 'the patient clinical header fields can only be changed by an admin'
            USING ERRCODE = '42501',
                  CONSTRAINT = 'patients_admin_only_columns';
    END IF;
    RETURN NEW;
END;
$$;
CREATE OR REPLACE FUNCTION patients_guard_admin_only_columns()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    IF NEW.primary_doctor_id IS DISTINCT FROM OLD.primary_doctor_id
       AND public.app_current_role() IS DISTINCT FROM 'admin' THEN
        RAISE EXCEPTION 'primary_doctor_id can only be changed by an admin'
            USING ERRCODE = '42501',
                  CONSTRAINT = 'patients_admin_only_columns';
    END IF;
    IF NEW.procedure_hospital_id IS DISTINCT FROM OLD.procedure_hospital_id
       AND public.app_current_role() IS DISTINCT FROM 'admin'
       AND NOT (public.app_current_role() = 'patient'
                AND public.app_session_user_status() IN ('pending_review', 'rejected')) THEN
        RAISE EXCEPTION 'procedure_hospital_id can only be changed by an admin'
            USING ERRCODE = '42501',
                  CONSTRAINT = 'patients_admin_only_columns';
    END IF;
    RETURN NEW;
END;
$$;

-- ── 6. Owner policies for the V32 definers (precedent: V28 dpa_owner_all) ───
CREATE POLICY patients_owner_all ON patients
    FOR ALL TO current_user USING (true) WITH CHECK (true);
CREATE POLICY hda_owner_all ON hospital_doctor_affiliations
    FOR ALL TO current_user USING (true) WITH CHECK (true);
CREATE POLICY hospitals_owner_all ON hospitals
    FOR ALL TO current_user USING (true) WITH CHECK (true);

-- ── 7. Baseline history for every existing user ─────────────────────────────
INSERT INTO user_status_history (user_id, from_status, to_status, actor_role, reason)
SELECT u.id, NULL, u.status, 'system', 'baseline at V31' FROM users u;
