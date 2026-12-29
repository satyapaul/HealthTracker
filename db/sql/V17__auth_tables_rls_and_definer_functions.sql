-- =============================================================================
-- V17 — RLS on the auth tables + narrow SECURITY DEFINER auth functions
-- (open item 3).
--
-- SECURITY-SENSITIVE (authorization/RLS, grants, SECURITY DEFINER): needs human
-- sign-off. This is a design choice made on the user's behalf.
--
-- Problem: users / auth_identities / auth_sessions / otp_challenges had no RLS
-- (V2 deferred it), and V2's blanket grant let the app role read every user's
-- phone and email, every OTP hash, and write any row.
--
-- Blast radius (investigated): the only application code and SQL that read or
-- write these tables is apps/api/functions/auth/adapters/pg.ts. No other adapter
-- or view reads or joins `users`. Foreign keys to users(id) from other tables
-- are validated by Postgres internally and are not subject to RLS.
--
-- Design:
--   1. ENABLE + FORCE RLS on all four tables.
--   2. App role: privileges on all four tables are revoked, then the single
--      read it legitimately needs is granted back: SELECT on its OWN users row
--      (policy users_self_select). No other app-role policy exists, so
--      auth_identities, auth_sessions and otp_challenges (including otp_hash)
--      are unreadable and all four tables are unwritable by the app role.
--   3. Table owner: because of FORCE, a non-superuser owner would be subject to
--      the policies too and the definer functions below would stop working.
--      A permissive policy TO the owner role (name resolved at migrate time)
--      keeps the definer functions working. The app role cannot assume the
--      owner role.
--   4. The pre-login operations go through the SECURITY DEFINER functions below
--      (search_path pinned, pg_temp last; EXECUTE revoked from PUBLIC and
--      granted to the app role only). Each takes only the identifiers it needs,
--      looks up by exact key, and returns only the auth domain's columns. There
--      is no list/search-all variant. auth_create_user cannot choose a role or
--      status (always patient/active, matching the identity service).
--      auth_revoke_sessions only accepts the session user's own id.
--
-- Residual risk (recorded in docs/security/data-layer-validation-findings.md):
-- the functions are callable by the app role with arbitrary identifiers, so a
-- compromised API can still look up a user by id/email/phone-identity or a
-- challenge by its (unguessable) uuid, and can link an identity to a user id.
-- That is the minimum the pre-login flow needs; it cannot enumerate or dump.
-- =============================================================================
ALTER TABLE users           ENABLE ROW LEVEL SECURITY;
ALTER TABLE users           FORCE  ROW LEVEL SECURITY;
ALTER TABLE auth_identities ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth_identities FORCE  ROW LEVEL SECURITY;
ALTER TABLE auth_sessions   ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth_sessions   FORCE  ROW LEVEL SECURITY;
ALTER TABLE otp_challenges  ENABLE ROW LEVEL SECURITY;
ALTER TABLE otp_challenges  FORCE  ROW LEVEL SECURITY;
REVOKE ALL ON users, auth_identities, auth_sessions, otp_challenges FROM ${app_db_role};
GRANT SELECT ON users TO ${app_db_role};
CREATE POLICY users_self_select ON users
    FOR SELECT TO ${app_db_role}
    USING (id = app_current_user_id());
-- Owner policies so the SECURITY DEFINER functions keep working under FORCE RLS.
DO $$
DECLARE
    t TEXT;
BEGIN
    FOREACH t IN ARRAY ARRAY['users', 'auth_identities', 'auth_sessions', 'otp_challenges'] LOOP
        EXECUTE format(
            'CREATE POLICY %I ON %I FOR ALL TO %I USING (true) WITH CHECK (true)',
            t || '_owner_all', t, current_user);
    END LOOP;
END
$$;
-- ── Definer functions ───────────────────────────────────────────────────────
CREATE FUNCTION auth_find_identity(p_provider auth_provider, p_subject TEXT)
RETURNS TABLE (id UUID, user_id UUID, provider auth_provider, provider_subject TEXT)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT i.id, i.user_id, i.provider, i.provider_subject
      FROM auth_identities i
     WHERE i.provider = p_provider AND i.provider_subject = p_subject
$$;
CREATE FUNCTION auth_find_user_by_id(p_user_id UUID)
RETURNS TABLE (id UUID, role user_role, display_name TEXT, email CITEXT,
               phone_number TEXT, status user_status, linked_patient_id UUID)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT u.id, u.role, u.display_name, u.email, u.phone_number, u.status,
           u.linked_patient_id
      FROM users u WHERE u.id = p_user_id
$$;
CREATE FUNCTION auth_find_user_by_email(p_email CITEXT)
RETURNS TABLE (id UUID, role user_role, display_name TEXT, email CITEXT,
               phone_number TEXT, status user_status, linked_patient_id UUID)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT u.id, u.role, u.display_name, u.email, u.phone_number, u.status,
           u.linked_patient_id
      FROM users u WHERE u.email = p_email
$$;
-- Role and status are fixed: a brand-new federated/OTP user is an active
-- patient (invite/allowlist elevation is a later work package).
CREATE FUNCTION auth_create_user(p_id UUID, p_display_name TEXT, p_email CITEXT,
                                 p_phone_number TEXT)
RETURNS TABLE (id UUID, role user_role, display_name TEXT, email CITEXT,
               phone_number TEXT, status user_status, linked_patient_id UUID)
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    INSERT INTO users AS u (id, role, display_name, email, phone_number, status)
    VALUES (p_id, 'patient', p_display_name, p_email, p_phone_number, 'active')
    RETURNING u.id, u.role, u.display_name, u.email, u.phone_number, u.status,
              u.linked_patient_id
$$;
CREATE FUNCTION auth_create_identity(p_id UUID, p_user_id UUID, p_provider auth_provider,
                                     p_subject TEXT, p_email_from_provider CITEXT)
RETURNS TABLE (id UUID, user_id UUID, provider auth_provider, provider_subject TEXT)
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    INSERT INTO auth_identities AS i (id, user_id, provider, provider_subject, email_from_provider)
    VALUES (p_id, p_user_id, p_provider, p_subject, p_email_from_provider)
    RETURNING i.id, i.user_id, i.provider, i.provider_subject
$$;
CREATE FUNCTION auth_touch_last_login(p_user_id UUID, p_at TIMESTAMPTZ)
RETURNS VOID
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    UPDATE users SET last_login_at = p_at WHERE id = p_user_id
$$;
CREATE FUNCTION auth_create_session(p_id UUID, p_user_id UUID, p_expires_at TIMESTAMPTZ)
RETURNS VOID
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    INSERT INTO auth_sessions (id, user_id, expires_at) VALUES (p_id, p_user_id, p_expires_at)
$$;
-- Sign-out: only the session user's own sessions can be revoked.
CREATE FUNCTION auth_revoke_sessions(p_user_id UUID, p_at TIMESTAMPTZ)
RETURNS INTEGER
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_rows INTEGER;
BEGIN
    IF p_user_id IS DISTINCT FROM app_current_user_id() THEN
        RAISE EXCEPTION 'auth_revoke_sessions: only the session user''s sessions may be revoked'
            USING ERRCODE = '42501';
    END IF;
    UPDATE auth_sessions SET revoked_at = p_at
     WHERE user_id = p_user_id AND revoked_at IS NULL;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    RETURN v_rows;
END;
$$;
CREATE FUNCTION auth_otp_insert(p_id UUID, p_phone_number TEXT, p_otp_hash TEXT,
                                p_expires_at TIMESTAMPTZ)
RETURNS VOID
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    INSERT INTO otp_challenges (id, phone_number, otp_hash, expires_at)
    VALUES (p_id, p_phone_number, p_otp_hash, p_expires_at)
$$;
-- The otp_hash must reach the auth domain to be verified; the lookup is by the
-- unguessable challenge uuid only (never by phone), so it cannot be scanned.
CREATE FUNCTION auth_otp_find(p_id UUID)
RETURNS TABLE (id UUID, phone_number TEXT, otp_hash TEXT, expires_at TIMESTAMPTZ,
               attempts INTEGER, verified_at TIMESTAMPTZ)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT c.id, c.phone_number, c.otp_hash, c.expires_at, c.attempts, c.verified_at
      FROM otp_challenges c WHERE c.id = p_id
$$;
CREATE FUNCTION auth_otp_increment_attempts(p_id UUID)
RETURNS INTEGER
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    UPDATE otp_challenges SET attempts = attempts + 1 WHERE id = p_id RETURNING attempts
$$;
CREATE FUNCTION auth_otp_invalidate(p_id UUID)
RETURNS VOID
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    DELETE FROM otp_challenges WHERE id = p_id
$$;
CREATE FUNCTION auth_otp_mark_verified(p_id UUID, p_at TIMESTAMPTZ)
RETURNS VOID
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    UPDATE otp_challenges SET verified_at = p_at WHERE id = p_id
$$;
DO $$
DECLARE
    f TEXT;
BEGIN
    FOREACH f IN ARRAY ARRAY[
        'auth_find_identity(auth_provider, text)',
        'auth_find_user_by_id(uuid)',
        'auth_find_user_by_email(citext)',
        'auth_create_user(uuid, text, citext, text)',
        'auth_create_identity(uuid, uuid, auth_provider, text, citext)',
        'auth_touch_last_login(uuid, timestamptz)',
        'auth_create_session(uuid, uuid, timestamptz)',
        'auth_revoke_sessions(uuid, timestamptz)',
        'auth_otp_insert(uuid, text, text, timestamptz)',
        'auth_otp_find(uuid)',
        'auth_otp_increment_attempts(uuid)',
        'auth_otp_invalidate(uuid)',
        'auth_otp_mark_verified(uuid, timestamptz)'
    ] LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO ${app_db_role}', f);
    END LOOP;
END
$$;
