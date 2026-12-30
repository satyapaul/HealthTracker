-- =============================================================================
-- V27 — audit_auth_events: append-only auth audit sink (Stage 1).
--
-- Holds event types and opaque references only: NO PHI (no phone numbers, emails,
-- names, OTP codes). subject_ref is a hash or opaque id chosen by the writer;
-- detail is for non-PHI technical context (e.g. {"reason":"expired"}).
--
-- Access: the app role may INSERT and SELECT only (no UPDATE/DELETE, so the table
-- is append-only). Pre-login events have no session user, so INSERT is allowed for
-- any role context. Only an admin session may read.
-- =============================================================================
CREATE TABLE audit_auth_events (
    id           UUID        PRIMARY KEY DEFAULT uuid_generate_v4(),
    event_type   TEXT        NOT NULL CHECK (btrim(event_type) <> ''),
    user_id      UUID,
    subject_ref  TEXT,
    occurred_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    detail       JSONB       NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX idx_audit_auth_events_occurred_at ON audit_auth_events (occurred_at);
CREATE INDEX idx_audit_auth_events_user_id     ON audit_auth_events (user_id) WHERE user_id IS NOT NULL;
ALTER TABLE audit_auth_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_auth_events FORCE  ROW LEVEL SECURITY;
-- ALTER DEFAULT PRIVILEGES (V2) grants new tables to the app role, so revoke first.
REVOKE ALL ON audit_auth_events FROM ${app_db_role};
GRANT SELECT, INSERT ON audit_auth_events TO ${app_db_role};
CREATE POLICY aae_insert ON audit_auth_events
    FOR INSERT TO ${app_db_role}
    WITH CHECK (true);
CREATE POLICY aae_admin_select ON audit_auth_events
    FOR SELECT TO ${app_db_role}
    USING (app_current_role() = 'admin');
