-- =============================================================================
-- V13 — Enforce append-only at the GRANT level (conventions.md: "Immutable
-- records are immutable ... no UPDATE/DELETE paths").
--
-- FINDING (surfaced by the first real-PostgreSQL integration run, WP "data-layer
-- validation"): V2 granted SELECT/INSERT/UPDATE/DELETE on ALL TABLES to the app
-- role and set matching default privileges. V6 and V11 *document* that the app
-- role has no UPDATE/DELETE on the append-only tables, but nothing ever revoked
-- it. Consequences against a real database:
--
--   * dose_changes, doctor_responses: carry an admin `FOR ALL` RLS policy, so an
--     admin session COULD rewrite or delete recorded dose-change history and
--     doctor responses through the application role.
--   * chat_messages: no UPDATE/DELETE policy exists, so mutations silently
--     affect 0 rows — safe today, but only by omission, not by design.
--
-- FIX: revoke UPDATE and DELETE from the application role on the three
-- append-only tables. A missing grant fails LOUDLY (`permission denied`) and
-- cannot be re-opened by adding an RLS policy later. This only REMOVES
-- privileges; it grants nothing new.
--
-- NOT AFFECTED:
--   * chat_messages read receipts keep working: chat_mark_read() is
--     SECURITY DEFINER and runs with the function owner's rights (V11).
--   * INSERT and SELECT are unchanged for every role.
--
-- FOLLOW-UP (documented, not done here): the virus-scan Lambda must set
-- chat_messages.is_released = TRUE when a chat attachment scans clean (LLD
-- chat flow). Its DB adapter is not written yet. It must NOT rely on a raw
-- UPDATE by this role; give it a narrow SECURITY DEFINER function (like
-- chat_mark_read) that can only release a message whose attachment is `clean`.
--
-- Security-sensitive (authorization/grants): requires human sign-off per
-- conventions.md before acceptance.
-- =============================================================================

REVOKE UPDATE, DELETE ON dose_changes     FROM ${app_db_role};
REVOKE UPDATE, DELETE ON doctor_responses FROM ${app_db_role};
REVOKE UPDATE, DELETE ON chat_messages    FROM ${app_db_role};
