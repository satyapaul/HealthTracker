-- =============================================================================
-- V24 — close five INSERT-forgery gaps (sixth pass; see
-- docs/security/data-layer-validation-findings.md "Resolved (sixth pass)").
--
-- SECURITY-SENSITIVE (authorization/RLS, SECURITY DEFINER): needs human
-- sign-off. The user approved fixing all five with the recommended fixes.
-- V7/V9/V11/V12 are not edited (DROP/ALTER POLICY).
--
-- 1. chat_messages system cards: cm_system_insert (V12) had no role/thread check.
--    The policy is dropped. System cards are written only through
--    chat_post_system_card(), a SECURITY DEFINER function that requires an
--    app_current_role() = 'admin' session (the trusted context postSystemCard
--    already runs under), an existing thread, and (if given) a linked follow-up
--    row of the same patient. Any other caller gets SQLSTATE 42501.
-- 2. cm_patient_insert / cm_doctor_insert: sender_role must equal the session
--    role; patients must insert is_released = TRUE (a patient cannot hold their
--    own message back). urgency_flag stays patient-chosen by design.
-- 3. notifications_insert: user_id = caller, or admin (trusted dispatcher runs as
--    admin). A patient can no longer notify another user.
-- 4. att_patient_insert: uploaded_by = caller, and the parent row must be
--    status 'draft' (user decision: no post-submit uploads).
-- 5. catt_insert: the parent message must have been sent by the caller.
--    scan_status = 'pending' is still forced by V16.
-- Violations raise 42501 (RLS), mapped to DbPermissionError -> 403.
-- =============================================================================

-- 1. system cards via a trusted function only.
DROP POLICY cm_system_insert ON chat_messages;

CREATE OR REPLACE FUNCTION chat_post_system_card(
    p_thread_id UUID,
    p_body      TEXT,
    p_linked_follow_up_row_id UUID DEFAULT NULL
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_patient UUID;
    v_id      UUID;
BEGIN
    IF app_current_role() IS DISTINCT FROM 'admin' THEN
        RAISE EXCEPTION 'system cards may only be posted by the trusted system context'
            USING ERRCODE = '42501';
    END IF;
    SELECT t.patient_id INTO v_patient FROM chat_threads t WHERE t.id = p_thread_id;
    IF v_patient IS NULL THEN
        RAISE EXCEPTION 'thread not found' USING ERRCODE = '42501';
    END IF;
    IF p_linked_follow_up_row_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM follow_up_rows f
        WHERE f.id = p_linked_follow_up_row_id AND f.patient_id = v_patient
    ) THEN
        RAISE EXCEPTION 'linked row does not belong to the thread patient'
            USING ERRCODE = '42501';
    END IF;
    INSERT INTO chat_messages (thread_id, sender_user_id, sender_role, body,
                               linked_follow_up_row_id, is_released)
    VALUES (p_thread_id, NULL, 'system', p_body, p_linked_follow_up_row_id, TRUE)
    RETURNING id INTO v_id;
    RETURN v_id;
END;
$$;
COMMENT ON FUNCTION chat_post_system_card(UUID, TEXT, UUID) IS
    'Trusted system-card path: admin session only; appends one sender_role=system '
    'message to an existing thread. SECURITY DEFINER (V24).';
REVOKE ALL ON FUNCTION chat_post_system_card(UUID, TEXT, UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION chat_post_system_card(UUID, TEXT, UUID) TO ${app_db_role};

-- 2. pin sender_role (and is_released for patients).
ALTER POLICY cm_patient_insert ON chat_messages
    WITH CHECK (
        app_current_role() IN ('patient', 'caregiver')
        AND sender_user_id = app_current_user_id()
        AND sender_role::text = app_current_role()
        AND is_released = TRUE
        AND thread_id IN (
            SELECT t.id FROM chat_threads t
            WHERE t.patient_id  = app_current_patient_id()
              AND t.thread_type = 'patient_care_team'
        )
    );
ALTER POLICY cm_doctor_insert ON chat_messages
    WITH CHECK (
        app_current_role() = 'doctor'
        AND sender_user_id = app_current_user_id()
        AND sender_role = 'doctor'
        AND thread_id IN (SELECT id FROM chat_threads)
    );

-- 3. notifications: own user or admin.
ALTER POLICY notifications_insert ON notifications
    WITH CHECK (
        user_id = app_current_user_id()
        OR app_current_role() = 'admin'
    );

-- 4. attachments: uploader is the caller; parent row still a draft.
ALTER POLICY att_patient_insert ON attachments
    WITH CHECK (
        app_current_role() IN ('patient', 'caregiver')
        AND uploaded_by = app_current_user_id()
        AND follow_up_row_id IN (
            SELECT id FROM follow_up_rows
            WHERE  patient_id = app_current_patient_id()
              AND  status = 'draft'
        )
    );

-- 5. chat_attachments: the parent message must be the caller's own.
ALTER POLICY catt_insert ON chat_attachments
    WITH CHECK (
        message_id IN (
            SELECT id FROM chat_messages
            WHERE  sender_user_id = app_current_user_id()
        )
    );
