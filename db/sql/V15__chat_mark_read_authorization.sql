-- =============================================================================
-- V15 — chat_mark_read(): add the authorization V11 left out (open item 1).
--
-- V11's chat_mark_read(message_id, reader_id) was SECURITY DEFINER (bypasses RLS)
-- and trusted both arguments, so any caller could append any reader to ANY
-- message, including another patient's or an internal doctor-consult message.
--
-- SECURITY-SENSITIVE (authorization/RLS): needs human sign-off.
--
-- Same signature (CREATE OR REPLACE), so callers and the chat domain port are
-- unchanged. New behaviour:
--   * The reader is the session user (app_current_user_id()). A p_reader_id that
--     differs is REJECTED (42501), not ignored, so a spoof attempt is loud.
--   * A message is touched only if the caller can SEE it under the V11 chat RLS
--     rules (re-stated here because a definer function bypasses RLS):
--       patient/caregiver: released message in their own patient_care_team
--                          thread (never doctor_internal_consult, never held);
--       doctor:            message in a thread of a patient whose
--                          primary_doctor_id is the caller (V11 ct_doctor_select
--                          + cm_doctor_select; Phase 6 adds authorization grants).
--     Admin is NOT included: admins can read messages (cm_admin_select) but are
--     not care-team participants, so they get no read receipts (least privilege).
--   * A non-visible or unknown message id is a silent no-op (does not reveal
--     whether the id exists).
--   * Still append-once (idempotent) and touches only read_by_user_ids.
-- search_path stays pinned (pg_temp last so temp objects cannot shadow).
-- =============================================================================
CREATE OR REPLACE FUNCTION chat_mark_read(p_message_id UUID, p_reader_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_user_id UUID := app_current_user_id();
    v_role    TEXT := app_current_role();
BEGIN
    IF v_user_id IS NULL THEN
        RAISE EXCEPTION 'chat_mark_read: no session user' USING ERRCODE = '42501';
    END IF;
    IF p_reader_id IS DISTINCT FROM v_user_id THEN
        RAISE EXCEPTION 'chat_mark_read: reader must be the session user'
            USING ERRCODE = '42501';
    END IF;

    UPDATE chat_messages m
    SET    read_by_user_ids = array_append(m.read_by_user_ids, v_user_id)
    WHERE  m.id = p_message_id
      AND  NOT (v_user_id = ANY (m.read_by_user_ids))          -- append once only
      AND  EXISTS (
            SELECT 1
            FROM   chat_threads t
            WHERE  t.id = m.thread_id
              AND (
                    (v_role IN ('patient', 'caregiver')
                     AND m.is_released = TRUE
                     AND t.thread_type = 'patient_care_team'
                     AND t.patient_id  = app_current_patient_id())
                 OR (v_role = 'doctor'
                     AND EXISTS (
                           SELECT 1 FROM patients p
                           WHERE  p.id = t.patient_id
                             AND  p.primary_doctor_id = v_user_id))
              )
      );
END;
$$;

COMMENT ON FUNCTION chat_mark_read(UUID, UUID) IS
    'C-05 read receipt: sole permitted mutation of chat_messages. SECURITY DEFINER; '
    'reader is forced to the session user (a different p_reader_id raises 42501) and '
    'the message must be visible to the caller under the chat RLS rules (V15). '
    'Appends once; touches only read_by_user_ids.';

REVOKE ALL ON FUNCTION chat_mark_read(UUID, UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION chat_mark_read(UUID, UUID) TO ${app_db_role};
