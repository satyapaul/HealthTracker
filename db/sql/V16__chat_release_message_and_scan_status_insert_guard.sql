-- =============================================================================
-- V16 — virus-scan release path + scan_status insert guard (open item 2).
--
-- SECURITY-SENSITIVE (authorization/RLS, grants, SECURITY DEFINER): needs human
-- sign-off.
--
-- (a) chat_release_message(): after V13 the app role cannot UPDATE chat_messages,
--     so a message held for scan (is_released = FALSE) could never be released.
--     This narrow SECURITY DEFINER function is the only way: it sets
--     is_released = TRUE on one message, only if the message is currently
--     unreleased AND it has at least one attachment AND every attachment has
--     scan_status = 'clean'. A message with any pending or quarantined
--     attachment, or with no attachment, is never released. Returns TRUE if it
--     released the message, FALSE otherwise (no hint whether the id exists beyond
--     that). It touches only is_released. It takes no caller-controlled status:
--     the state it trusts is the scan_status column, which the app role can no
--     longer forge (see (b)). search_path is pinned, pg_temp last.
--
-- (b) INVESTIGATION RESULT (two forgery paths, both closed here):
--     1. INSERT: patient/caregiver (and, for chat, any role that can see the
--        message) could INSERT an attachment row with scan_status = 'clean'
--        directly, bypassing the scan. A RESTRICTIVE INSERT policy on both
--        tables now requires scan_status = 'pending' for every app-role session.
--     2. UPDATE: V2's blanket grant left postopcare_app with UPDATE/DELETE on
--        chat_attachments (V11 documents it as append-only but only granted
--        SELECT, INSERT; V13 missed it) and UPDATE on attachments. Patient and
--        doctor sessions were stopped only by the absence of an UPDATE policy,
--        but the admin FOR ALL policies (att_admin_all, catt_admin_all) let an
--        admin session set scan_status = 'clean'. UPDATE is revoked on both
--        tables (and DELETE on chat_attachments). No application code updates
--        either table; the scanner is a separate scoped service role (V7
--        header). attachments keeps DELETE (not part of this item).
-- -- =============================================================================
CREATE OR REPLACE FUNCTION chat_release_message(p_message_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_rows INTEGER;
BEGIN
    UPDATE chat_messages m
    SET    is_released = TRUE
    WHERE  m.id = p_message_id
      AND  m.is_released = FALSE
      AND  EXISTS (SELECT 1 FROM chat_attachments a
                   WHERE  a.message_id = m.id AND a.scan_status = 'clean')
      AND  NOT EXISTS (SELECT 1 FROM chat_attachments a
                       WHERE  a.message_id = m.id AND a.scan_status <> 'clean');
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    RETURN v_rows > 0;
END;
$$;
COMMENT ON FUNCTION chat_release_message(UUID) IS
    'Virus-scan release path: sets chat_messages.is_released = TRUE only for an '
    'unreleased message whose attachments are all scan_status = clean (>= 1). '
    'SECURITY DEFINER; touches only is_released (V16).';
REVOKE ALL ON FUNCTION chat_release_message(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION chat_release_message(UUID) TO ${app_db_role};

-- (b) The app role may only create attachments as 'pending'.
CREATE POLICY att_scan_pending_insert ON attachments
    AS RESTRICTIVE FOR INSERT TO ${app_db_role}
    WITH CHECK (scan_status = 'pending');
CREATE POLICY catt_scan_pending_insert ON chat_attachments
    AS RESTRICTIVE FOR INSERT TO ${app_db_role}
    WITH CHECK (scan_status = 'pending');
REVOKE UPDATE ON attachments FROM ${app_db_role};
REVOKE UPDATE, DELETE ON chat_attachments FROM ${app_db_role};
