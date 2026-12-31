# Data-layer validation — findings

**What this is.** The first time the platform's migrations and auth code ran
against a **real PostgreSQL 16 + Redis** (docker-compose, local). Until now
everything was verified only against in-memory fakes. Reproduce with:

```sh
npm run db:up && npm run db:migrate   # Postgres 16 + Redis, apply V1–V17
npm run test:integration              # 87 tests: RLS invariants, auth, patient, follow-up
```

**Status:** awaiting human sign-off (conventions.md: auth, authorization/RLS and
grants need sign-off before acceptance). Nothing here has been applied to a
shared environment.

## Result

- **V1–V17 apply cleanly** on PostgreSQL 16.16. (WP 0.4 "apply" DoD retired.
  Rollback is not testable: Flyway OSS has no undo migrations.)
- **RLS holds** for the core invariants (WP 1.3 DoD retired): cross-patient
  reads/writes denied, doctor access limited to `doctor_patient_assignments`,
  fail-closed with no session context, no context leak across a pooled
  connection, `engagement_hospital_id` required by the database, patients never
  see the internal consult thread.
- **OTP sign-in works end to end** on real stores (bcrypt-hashed challenge,
  user/identity/session rows, Redis session with TTL, `/auth/me`, rate limit,
  sign-out).

## Defects found and fixed (all invisible to the fake-backed unit tests)

| #   | Defect                                                                                                                                                                                                                                                    | Severity | Fix                                                                                                                          |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------- |
| 1   | **OTP attempt counter never persisted.** The handler incremented `attempts` then threw inside the transaction, so a real DB rolled the write back. The 5-attempt brute-force limit never engaged.                                                         | High     | `otp-verify.ts` now returns the failure, commits, then throws. Regression: integration lockout test.                         |
| 2   | **A verified OTP could be replayed** to mint more sessions (`verified_at` was never checked), contrary to the spec's single-use rule.                                                                                                                     | High     | `otp-verify.ts` rejects a used challenge. Regressions: unit + integration.                                                   |
| 3   | **`postopcare_app` could UPDATE/DELETE append-only tables.** V2's blanket grant was never revoked, though V6/V11 document otherwise. `dose_changes` and `doctor_responses` also carry an admin `FOR ALL` policy, so an admin could rewrite audit history. | High     | New migration **V13** revokes UPDATE/DELETE on `dose_changes`, `doctor_responses`, `chat_messages`. Removes privileges only. |

## Resolved open items

1. **`chat_mark_read()` had no authorization check.** RESOLVED by new migration
   **V15** (same signature, `CREATE OR REPLACE`; V11 untouched). The reader is the
   session user (`app_current_user_id()`); a different `p_reader_id` (or NULL) is
   rejected with `42501`. The message must be visible to the caller under the V11
   chat rules, re-stated inside the definer function because it bypasses RLS:
   patient/caregiver need a released message in their own `patient_care_team`
   thread (never `doctor_internal_consult`, never held-for-scan); a doctor needs to
   be the patient's `primary_doctor_id` (the only doctor branch V11 has; Phase 6
   grants will extend it). A non-visible or unknown id is a silent no-op. Still
   append-once, `SECURITY DEFINER`, `search_path = public, pg_temp`, EXECUTE
   revoked from PUBLIC and granted to the app role only. Choice made on the
   user's behalf: admins get no read receipts (they can read messages but are not
   care-team participants). The chat domain needed no code change (the port
   already passes the session user as reader). The older `rls` test that marked
   read with another user's id as the reader asserted the vulnerability; it now
   passes the caller's own id. New `integration/chat-mark-read.integration.test.ts`
   (12 tests): cross-patient, internal-consult, held message, reader spoof and
   NULL, own-thread success, idempotency, primary vs non-primary doctor, admin,
   unknown id, PUBLIC execute revoked and no direct UPDATE.

2. **OTP send rate limit was not atomic** (`INCR` then `EXPIRE`). RESOLVED: new
   `RedisPort.incrWithExpire(key, ttlSeconds)` runs `INCR` and, if the key has
   no TTL (new key, or an orphan left by a crash), `EXPIRE` in one Lua script on
   Redis. It is self-healing: a counter already stuck at TTL -1 gets a TTL on the
   next send. `enforceSendRateLimit` uses it. The unit fake and harness
   `TtlRedis` implement it (the 4th send in the window is still 429). Integration
   test on real Redis covers: TTL present after a send; a TTL-less key is healed
   and not blocked forever; 4th send is 429. `incr`/`expire` stay on the port,
   unused by this flow.

3. **Strict RLS normalizer vs. new users.** RESOLVED (design choice made on the
   user's behalf; needs sign-off). `normalizeAuthorizerContext` is unchanged and
   stays strict (patient/caregiver require a `patientId`). New named opt-in
   `normalizeAuthContextAllowingUnlinkedPatient` in `@postopcare/common` allows
   ONLY role `patient` with no `patientId` (a brand-new SMS/OAuth user with no
   chart) and returns `patientId: null`; caregiver is still strict, and all other
   rules delegate to the strict normalizer. The auth adapter's `setSessionContext`
   uses it in place of its former ad-hoc direct `setRlsContext` bypass (side
   effect: auth now also forces doctor/admin to a null patient scope and rejects an
   unlinked caregiver instead of passing it through). A guard test
   (`functions/auth/__tests__/rls-optin-guard.test.ts`) fails if any production
   source other than `functions/auth/adapters/pg.ts` references the opt-in.
   `integration/unlinked-patient.integration.test.ts` (17 tests) proves on real
   Postgres that this context sees zero rows in patients, follow_up_rows,
   attachments, chat_threads/messages/attachments, assignments, dose_changes,
   doctor_responses, milestones, reminder_schedules and notifications, cannot
   insert into the core ones, and cannot update/delete existing rows. Item 3
   (V17) now closes the `users`/auth-table exposure for this context too.

4. **Virus-scan release path.** RESOLVED by new migration **V16**. New
   `chat_release_message(p_message_id)` (`SECURITY DEFINER`, `search_path = public,
pg_temp`, EXECUTE revoked from PUBLIC and granted to the app role only) sets
   `is_released = TRUE` on one message, only if it is currently unreleased, has at
   least one attachment and every attachment is `clean`. A pending or quarantined
   attachment, a mix, no attachment, an already released message or an unknown id
   all return `FALSE` and change nothing. It touches only `is_released`. The
   virus-scan Lambda's DB adapter is not written (out of scope).
   **Finding from the scan_status investigation (real tests, `integration/chat-release-scan.integration.test.ts`, 16 tests):**
   the app role could forge a clean scan in two ways.
   (a) **INSERT:** patient/caregiver could `INSERT` into `attachments` (V7) and
   `chat_attachments` (V11) with `scan_status = 'clean'`, skipping the scan (and,
   with the new release function, self-releasing a held chat message). FIXED: a
   `RESTRICTIVE` INSERT policy on both tables requires `scan_status = 'pending'`.
   (b) **UPDATE/DELETE:** V2's blanket grant left `postopcare_app` with UPDATE and
   DELETE on `chat_attachments` (V11 says append-only and grants only SELECT,
   INSERT; V13 missed it) and UPDATE on `attachments`. Patient and doctor
   sessions were stopped only because no UPDATE policy exists, so UPDATE touched 0
   rows. An admin session was NOT stopped: `att_admin_all` / `catt_admin_all` are
   `FOR ALL`, so an admin could mark any upload `clean` or delete a chat
   attachment. FIXED: V16 revokes UPDATE on `attachments` and UPDATE, DELETE on
   `chat_attachments`. No application code updates either table; the scanner is a
   separate scoped role (V7 header). `attachments` keeps DELETE (not in scope).
   Side effect to confirm: after V16 nothing running as the app role can change
   `scan_status`; the future scanner role must be granted this explicitly.

5. **Auth tables had no RLS** (formerly open item 3). RESOLVED by new migration
   **V17**. This is the safer design, chosen on the user's behalf (not just
   accepted). `users`, `auth_identities`, `auth_sessions` and `otp_challenges`
   now have ENABLE + FORCE RLS. The app role lost all privileges on them except
   `SELECT` on its own `users` row (policy `users_self_select`); it can no longer
   read other users' phone/email, any `otp_challenges.otp_hash`, identities or
   sessions, and cannot write any of the four tables. A permissive policy for the
   table owner role (resolved at migrate time) keeps the definer functions
   working under FORCE; the app role cannot become the owner.
   The pre-login operations run through 13 narrow `SECURITY DEFINER` functions
   (`auth_find_identity`, `auth_find_user_by_id`, `auth_find_user_by_email`,
   `auth_create_user`, `auth_create_identity`, `auth_touch_last_login`,
   `auth_create_session`, `auth_revoke_sessions`, `auth_otp_insert`,
   `auth_otp_find`, `auth_otp_increment_attempts`, `auth_otp_invalidate`,
   `auth_otp_mark_verified`): `search_path = public, pg_temp`, EXECUTE revoked
   from PUBLIC, granted to the app role only. Each takes only the identifiers it
   needs, looks up by exact key and returns only the auth columns. There is no
   list/search-all variant. `auth_create_user` fixes role = patient and status =
   active (it cannot mint admins). `auth_revoke_sessions` rejects any id other
   than the session user's. `adapters/pg.ts` now calls only these functions.
   **Blast radius (investigated):** nothing else reads or joins `users`: the
   patient, followup, dose, hospital adapters and V4-V16 SQL only reference
   `users(id)` in foreign keys (checked internally by Postgres, not subject to
   RLS). So the minimum policy is own-row SELECT; no display-name access was
   needed. Doctor display names for the UI will need their own narrow function
   when a domain first needs them.
   **Residual risk (stated, not hidden):** the functions are callable with
   arbitrary identifiers by the app role, so a compromised API can still look up
   one user by id/email/identity, fetch one OTP challenge (including its bcrypt
   hash) by its unguessable uuid, create a patient user, and link an identity to
   any user id (`auth_create_identity` trusts the caller's email-verified
   check). It cannot enumerate or dump. `auth_find_user_by_id` and the OTP
   functions are used before a session exists, so they cannot require a session
   user. Tests: `integration/auth-rls.integration.test.ts` (11).

## Open items needing a decision

The five items originally listed here are resolved (see "Resolved open items"
above). These decisions, found in the second and third passes below, are still
open and unchanged:

1. ~~A patient can change their own `primary_doctor_id` / `procedure_hospital_id`.~~
   **Resolved in the fourth pass (V18), see "Resolved (fourth pass)" below.**
2. ~~`fur_patient_update` WITH CHECK does not require `status = 'draft'`.~~
   **Resolved in the fourth pass (V19), see "Resolved (fourth pass)" below.**
3. ~~`fur_doctor_update` covers every column.~~
   **Resolved in the fourth pass (V20), see "Resolved (fourth pass)" below.**
4. ~~`fur_doctor_select` shows DRAFT rows to the assigned doctor.~~
   **Resolved in the fourth pass (V21), see "Resolved (fourth pass)" below.**
5. ~~**An assigned non-primary doctor gets Virtual only** from the hospital picker.~~
   **Resolved in the fourth pass (V22), see "Resolved (fourth pass)" below.**

## Resolved (fourth pass)

Decisions below were made on the user's behalf (approved defaults) and still need
human sign-off. Items are appended here as they are closed.

### Item A: patient could change own `primary_doctor_id` / `procedure_hospital_id` (V18)

**Chosen:** both columns are admin-only.

- **DB (V18, `patients_guard_admin_only_columns`):** a `BEFORE UPDATE OF
primary_doctor_id, procedure_hospital_id` trigger rejects any change
  (`IS DISTINCT FROM`, including setting NULL) unless `app_current_role() = 'admin'`.
  It raises SQLSTATE `42501` with a fixed message and constraint name
  `patients_admin_only_columns` (no values, no PHI). SECURITY INVOKER, `search_path`
  pinned, no new grants. A column-level GRANT was rejected because the app role is
  shared by patients, doctors and admins; a WITH CHECK was rejected because it cannot
  see the old row.
- **API (`updatePatient`):** a non-admin that sends either field gets the current
  row read under RLS. A value equal to the stored one is dropped (no-op, still 200);
  a different value is a `403 FORBIDDEN` before any write. The DB `42501` is also
  mapped (new `DbPermissionError` / `classifyPgPermissionError` in `@postopcare/common`,
  used by the patient adapter only) to `403`, never a raw 500. `classifyPgError` is
  unchanged, so other domains' behavior did not change.
- **Tests:** unit (fake models the trigger; 403 for patient and caregiver,
  mixed update changes nothing, unchanged re-send 200, admin 200, cross-patient 404,
  DB-guard error maps to 403) and 11 integration tests (API spoofing attempts for
  both columns, unchanged re-send, admin change, raw `postopcare_app` UPDATEs as
  patient / doctor / admin, NULL-ing, other columns still editable).
- **Mutation check:** trigger disabled: 3 DB integration tests fail. API guard
  removed with trigger and mapping on: all tests still pass (the DB guard plus the
  mapping alone produce the same 403; the API check is defense in depth and is
  covered only when the mapping is also removed). Guard and mapping both removed:
  5 unit and 2 integration tests fail. All restored afterwards.

New findings and open points (not changed here):

- **Other patient-editable header fields are questionable.** `patients_patient_update`
  still lets a patient edit `name`, `diagnosis`, `histopathology`,
  `anastomosis_type`, `date_of_operation`, `age_years`, `sex`, `contact_email`,
  `photo_url` and `default_followup_hospital_id` on their own row. At the DB layer
  they can also change `max_id` (the API does not expose it). Several are clinical
  or identity fields that an admin onboards. Decision needed on which should be
  admin-only too.
- **UUID comparison is string-based in the API.** A non-admin re-sending the same
  id in a different case (e.g. upper-case UUID) is treated as a change and gets 403,
  while Postgres would consider it equal. Conservative and safe; a malformed id from a
  patient is also 403 rather than 400.
- **Fake vs. real:** the fake throws `DbPermissionError` directly from
  `updatePatient`, while the real adapter receives a pg error and converts it in
  `guarded`. The fake compares strings, Postgres compares uuids.
- **Any session without `app.current_role = 'admin'` is blocked, including a
  superuser or ops session.** Maintenance and the future case-transfer flow
  (Phase 6, which also changes the primary doctor) must set the admin session
  context via the shared helper.
- **Existing paths:** a patient profile edit that re-sends `primaryDoctorId` /
  `procedureHospitalId` unchanged still succeeds. No other existing API path
  writes these columns. Nothing was left unimplemented.

### Item B: patient could set any status / doctor columns on a draft row (V19)

**Chosen:** a patient or caregiver may edit the patient-entered fields of their
own DRAFT row and may make exactly one status transition, `draft -> pending`
(submit). Everything else is rejected by the database.

- **DB (V19, `follow_up_rows_patient_update_guard`):** a `BEFORE UPDATE` row trigger,
  active only for `app_current_role() IN ('patient','caregiver')`. It rejects: any
  write when OLD.status is not `draft`; a status other than `draft`/`pending`;
  a change to `id`, `patient_id`, `created_at`, `doctor_prescribed_doses`,
  `reviewed_at`, `reviewed_by`, `corrected_by`, `corrected_at`, `correction_reason`;
  a `submitted_at` change outside the submit transition; and a submit that leaves
  `submitted_at` NULL. Editable: `pp_date`, `lab_values`, `drug_levels`,
  `patient_reported_doses`, `weight_kg`, `notes`, `engagement_hospital_id/name`.
  It raises SQLSTATE `42501`, fixed value-free message, constraint
  `follow_up_rows_patient_update_guard`. SECURITY INVOKER, `search_path` pinned,
  no grants. A trigger is required because RLS WITH CHECK cannot see OLD.
- **Policy (defense in depth):** `fur_patient_update` WITH CHECK now also requires
  `status IN ('draft','pending')` (`ALTER POLICY`; V5 untouched).
- **API:** the follow-up adapter maps 42501 to `DbPermissionError` (create, update,
  submit, attachment writes) and the service maps it to `403 FORBIDDEN`. The HTTP
  API never accepts `status` or doctor columns, so the only reachable path is the
  DB guard; extra body fields are ignored (tested).
- **Tests:** unit (fake models the trigger via `assertPatientUpdateAllowed`; 16
  patient/caregiver spoof cases, allowed edit and submit, admin unrestricted, 403
  mapping) and 31 integration tests (12 spoofs x patient/caregiver as raw
  `postopcare_app` UPDATEs, allowed edits and submit, pending row and other
  patient's row untouched, admin unrestricted, API edit+submit end to end, API
  body with spoofed fields ignored).
- **Mutation check:** trigger disabled: 24 integration tests fail. Trigger disabled
  and policy reverted to the V5 form: 25 fail. Fake guard made a no-op: 16 unit
  tests fail. All restored afterwards.

New findings and open points (not changed here):

- **Patient INSERT is still unrestricted (new finding).** `fur_patient_insert`
  only checks `patient_id`. A patient could INSERT a row directly as `reviewed`
  with `doctor_prescribed_doses` / `reviewed_*` set (the API never does). V19 only
  guards UPDATE. Decision needed: extend the guard to INSERT (status must be
  `draft`, doctor columns NULL).
  **Resolved in the fifth pass (V23), see "Resolved (fifth pass, gap 1)" below.**
- **Pending rows are fully frozen for patients** (as in V5); V19 does not add a
  withdraw (`pending -> draft`) path.
- **Admin and doctor sessions are unchanged.** `fur_doctor_update` (open item C)
  still lets a doctor write any column.
- **Fake vs. real:** the fake throws `DbPermissionError` directly; the real path
  gets a pg 42501 converted in `guarded`. The fake models columns present in
  `FollowupRowRecord` only (no `corrected_*`); those are covered by the integration
  tests. The service's `submitRow` / `updateRow` SQL already filters `status =
'draft'`, so a non-draft row yields 404 before the trigger, as before.
- **Existing paths:** none broken. Submit (including `submitted_at`) and draft
  edits pass unchanged. `guarded` now also converts a 42501 on insert/attachment
  writes to `DbPermissionError`, which the service maps to 403 on row create;
  attachment services do not map it (still a 500, as the raw error was before).
- A superuser/ops session with no patient/caregiver role context is not
  restricted by this trigger (it is only for patient/caregiver sessions).

### Item C: an assigned doctor could change every column of a follow-up row (V20)

**Chosen:** an assigned doctor may change only (1) the review columns and (2) the
hospital-correction columns. The database rejects everything else.

- **DB (V20, `follow_up_rows_doctor_update_guard`):** a `BEFORE UPDATE` row trigger,
  active only for `app_current_role() = 'doctor'`. Immutable: `id`, `patient_id`,
  `pp_date`, `lab_values`, `drug_levels`, `patient_reported_doses`, `weight_kg`,
  `notes`, `submitted_at`, `created_at`. The review columns
  (`doctor_prescribed_doses`, `status`, `reviewed_at`, `reviewed_by`) may change
  only in the transition `pending -> reviewed`, which requires `reviewed_at` set
  and `reviewed_by` = the session user. The correction columns (`engagement_hospital_id`,
  `engagement_hospital_name`, `corrected_by`, `corrected_at`, `correction_reason`)
  change only together with a hospital change, which requires `corrected_by` = the
  session user, a `corrected_at` different from the old one, and a non-blank
  `correction_reason`. A hospital change without these, or `corrected_*` written
  without a hospital change, is refused. Error: SQLSTATE `42501`, fixed
  value-free message, constraint `follow_up_rows_doctor_update_guard`. SECURITY
  INVOKER, `search_path` pinned, no grants. `fur_doctor_update` (row scope) is
  unchanged. A trigger is required because RLS WITH CHECK cannot see OLD.
- **API:** unchanged. The dose review path (`markReviewed`: doses, `status =
'reviewed'`, `reviewed_at`, `reviewed_by` = principal) already conforms and is
  tested end to end. No API path writes the hospital-correction columns today.
- **Tests:** unit (`doctor-update-guard.test.ts`, 27: 22 spoof cases, allowed review,
  allowed correction on a reviewed row, double review, unassigned doctor, admin
  unrestricted; plus 2 dose-fake tests) and 19 integration tests as raw
  `postopcare_app` doctor UPDATEs (16 column spoofs, moves to another patient both
  assigned and unassigned, review of a reviewed or draft row, allowed review,
  seven correction-audit negatives plus the allowed correction, admin unrestricted).
- **Old behavior asserted by a test and changed:** the characterization test in
  `dose.integration.test.ts` ("an assigned doctor can UPDATE engagement_hospital_id
  and move a row among ASSIGNED patients") documented the V6 hole. It was replaced
  by the V20 tests above. The sibling test ("the review path itself changes only
  the four review columns") is kept unchanged.
- **Mutation check:** trigger disabled: 19 integration tests fail. Fake guard made a
  no-op: 23 unit tests fail. Both restored afterwards.
  New findings and open points (not changed here):
- **Review columns are one-shot.** A doctor cannot amend `doctor_prescribed_doses`
  on an already reviewed row, nor change them on a pending row without reviewing.
  This is my reading of "pending -> reviewed only"; a later "amend prescription"
  feature would need its own, audited path.
- **Correction columns are writable only with a hospital change.** The doctor cannot
  edit the reason or timestamp of an earlier correction. `corrected_at` must differ
  from the previous value (two corrections in one transaction share `now()` and
  the second would be refused).
- **Corrections apply to draft rows too.** The doctor guard does not restrict by
  status for the hospital change; whether a doctor should see or touch DRAFT rows
  at all is open item 4.
- **Fake vs. real:** the fake throws `DbPermissionError` directly; the real path
  raises pg 42501. The fake models the correction columns through a test-only
  `FakeRow` type, since `FollowupRowRecord` does not expose `corrected_*`. The dose
  fake's `markReviewed` now also requires a pending row and `reviewed_by` = the
  session user, as the SQL plus trigger do. Neither fake models the FK to
  `hospitals`.
- **Existing paths:** none broken. If the dose service ever hit the guard it would
  surface as a 500 (the dose adapter does not map 42501); this cannot happen on the
  current review path.
- Superuser/ops sessions with no doctor role context are not restricted by this
  trigger.

### Item D: an assigned doctor could see DRAFT follow-up rows (V21)

**Chosen:** a doctor sees and updates only non-draft rows (`pending`, `reviewed`).
A draft behaves as if it did not exist for a doctor. Admin visibility is unchanged;
patient/caregiver see their own drafts as before.

- **DB (V21, policy change only):** `ALTER POLICY fur_doctor_select` now also requires
  `status IN ('pending','reviewed')`; `fur_doctor_update` gets the same predicate in
  USING and WITH CHECK, so the write path does not rely on the SELECT policy being
  applied. V5/V6 are untouched. Tables whose doctor policies sub-select
  `follow_up_rows` run that sub-select under RLS, so they inherit the rule.
- **API effects:** `GET /followup/patients/{id}/rows` (doctor) omits drafts.
  `PUT /followup/rows/{id}/response` on a draft is now `404 NOT_FOUND` (it was `409`)
  because `findRowForReview` no longer finds it. The doctor dashboard
  `GET /patients`: the pending count already counted only `pending`; the hospital
  filter (an `EXISTS` over `follow_up_rows`) no longer matches on a draft-only
  engagement, so a patient whose only row at a hospital is a draft is not listed for
  that hospital filter (still listed in the unfiltered dashboard).
- **Tests:** unit (fakes model the rule: followup, dose and patient dashboard;
  doctor-read test; dose draft now 404; dashboard draft engagement) and 8
  integration tests as raw `postopcare_app` doctor sessions and through the
  handlers (SELECT, count, FOR UPDATE, UPDATE, child-table sub-selects,
  pending -> draft refused, patient still sees own draft, review of a draft is 404
  and writes nothing, chart list, dashboard).
- **Old behavior asserted by tests and changed:** `dose.integration.test.ts` draft
  review `409` -> `404`; the V20 test "draft row being reviewed" expected the guard
  error and now expects 0 rows matched; `dose.test.ts` draft review `409` -> `404`;
  `patient.integration.test.ts` seeded patient C's only row as a draft and relied on
  it for the Virtual-hospital filter, now seeded `reviewed`.
- **Mutation check:** both policies reverted to the V6 form: 9 integration tests
  fail. Fakes made to show drafts: 3 unit tests fail. Both restored afterwards.

New findings and open points (not changed here):

- **Doctor corrections on draft rows (V20 open point) are now moot:** a doctor can
  no longer touch a draft at all, so the hospital correction path applies to
  pending/reviewed rows only.
- **No draft signal for doctors.** A doctor cannot see that a draft exists (no count,
  no placeholder).
- **Admin sees drafts.** Unchanged by decision; the admin role is not restricted.
- **Fake vs. real:** the patient fake models drafts through an extra flag on test
  engagements (`addEngagement(..., draft)`), the real SQL through RLS. The dose
  fake and followup fake filter on `status` in `canSee`; Postgres applies the policy
  to every statement including `FOR UPDATE`.
- **Existing paths:** a client that relied on `409` for reviewing a draft now gets
  `404`. No harness or web code branches on it. A doctor reaching a draft by id
  (attachments, presign, etc.) gets not-found like an unassigned doctor.

### Item E: assigned non-primary doctor got Virtual only from the picker (V22)

**Chosen:** any doctor in `doctor_patient_assignments` for a patient may read the
ACTIVE affiliations of that patient's primary doctor, so `GET /hospitals?forPatient=`
returns Virtual + the primary doctor's active affiliations (what the fake already did).

- **DB (V22, new policy only):** `hda_assigned_doctor_select` on
  `hospital_doctor_affiliations`: `FOR SELECT`, role `doctor`, `status = 'active'`, and
  `EXISTS` over `doctor_patient_assignments` joined to `patients` where the caller is
  assigned and `patients.primary_doctor_id = hospital_doctor_affiliations.doctor_id`.
  No grant change, no write path. It relies on item A (V18): `primary_doctor_id` is
  admin-only, so a patient or doctor cannot steer it. An unassigned doctor still sees
  only their own affiliations.
- **Tests:** unit (the hospital fake now models the affiliation RLS from the session
  context; picker for an assigned non-primary doctor; unassigned doctor sees none) and 4
  integration tests (picker via handler; raw doctor sessions: only active rows,
  unassigned doctor gets 0 rows, unrelated doctor's rows hidden, UPDATE/DELETE match 0 rows).
- **Old behavior asserted by a test and changed:** the integration "characterization"
  test that expected Virtual only for the assigned non-primary doctor now expects
  Virtual + the primary doctor's active affiliations.
- **Mutation check:** policy dropped: 2 integration tests fail. Fake's assigned-doctor
  branch removed: 2 unit tests fail. Both restored.
  New findings and open points (not changed here):
- **Wider raw read:** an assigned doctor can now read (via SQL, not any API route)
  the primary doctor's active `hospital_doctor_affiliations` rows including
  `role_at_hospital` and `is_primary`, not only hospital ids. Inactive rows stay hidden.
  `GET /doctors/me/affiliations` is unaffected (filters on the caller's id).
- **Picker cache** is keyed by source doctor, not caller. Access is checked before the
  cache, and the content is identical for every authorized caller, so no leak.
- **Fake vs. real:** the fake filters on `ctx` only when a session context was applied
  and does not model `status` per row beyond its active-affiliation set. Postgres
  evaluates the policy per row.
- **Existing paths:** no API path broke. Only the assigned non-primary doctor's picker
  result grows.

## Patient + follow-up repositories on real PostgreSQL (second pass)

`patient` and `followup` now have real adapters (`functions/patient/adapters/pg.ts`,
`functions/followup/adapters/pg.ts`: repository, attachments, hospital lookup),
wired in each `factory.ts` only when `DATABASE_URL` is set (else the fail-fast
stubs stay). Integration tests drive the real handlers (`handlerWithDeps`) as
`postopcare_app`: `integration/patient.integration.test.ts` (19) and
`integration/followup.integration.test.ts` (36). The in-memory demo harness is
unchanged.

### Additional defects found and fixed

| #   | Defect (all invisible to fakes)                                                                                                                                                                                                                                                          | Fix                                                                                                                                                                            | Regression test                                                                                                        |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| 4   | **Hospital validation ran with no RLS context** (it is called before the transaction). `patients` is fail-closed without context, so the primary doctor was never found; and `hospital_doctor_affiliations` had no policy a patient could read. Every non-Virtual hospital was rejected. | Optional `SessionContext` threaded through `HospitalPort`/`HospitalLookup`; the pg lookup applies it per call via `setRlsContext`. New migration **V14** `hda_patient_select`. | `engagement hospital rules > accepts an active affiliation...`; unit `hospital.test.ts` (context forwarding)           |
| 5   | **Raw Postgres errors became 500s** (and carry row values in `detail`): duplicate `(patient_id, pp_date)` race, duplicate `max_id`, duplicate attachment `object_key`, FK violation on a bad hospital/doctor id.                                                                         | `DbConstraintError` + `classifyPgError` in `@postopcare/common` (kind + constraint name only, never `detail`). Services map it to 409/400 after rollback.                      | `duplicate (patient_id, pp_date)` (3 tests), `a duplicate object key is a 409`, patient FK/dup tests; unit regressions |
| 6   | **Malformed input reached Postgres**: non-uuid ids (`GET /followup/rows/abc`), impossible dates (`2026-02-31` passes the `YYYY-MM-DD` regex), `weightKg` beyond `NUMERIC(5,2)`.                                                                                                          | Non-uuid ids return not-found/empty in the adapters; `22P02/22008/22007/22003/22001` map to 400.                                                                               | `invalid values are 400s, not raw 500s`, `a malformed row id is a 404`, `a malformed id is a 404`                      |
| 7   | **Reminder preferences key case.** The column stores `sms_enabled`/`whatsapp_enabled`; the API record is camelCase. The fake hid the mismatch.                                                                                                                                           | Adapter converts both ways (always writes snake_case, reads with defaults).                                                                                                    | `persists every field, with reminder preferences stored snake_case`                                                    |

Type-mapping notes handled in the adapters: `DATE` read as `YYYY-MM-DD` text
(no timezone shift), `NUMERIC`/`BIGINT` arrive as strings and are converted to
numbers, timestamps to ISO strings.

### Throw-after-write audit (verified clean)

Every failure path in `patient-service.ts`, `followup-service.ts` and
`attachment-service.ts` throws **before** the write, and the write is the last
statement in the transaction callback (create, update, submit, insert
attachment). Post-commit side effects (reminder cancellation, system card) run
after the transaction. The integration tests prove it for submit (the reminder
and card spies read the row as `pending` through a separate connection). The
only post-write failure is a database error, which correctly rolls back and is
now mapped to 4xx. No code change was needed.

### Do the tests actually fail when the logic is broken? (mutation checks)

Each mutation was applied temporarily, `npm run test:integration` was run, and
the mutation was reverted (final run: 87/87 green, adapter files byte-identical
to the committed versions).

| Mutation                                                  | Result                                                                                                                                                               |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Followup repo applies the context as `admin` (RLS bypass) | 5 failed: cross-patient read/edit/submit/list, doctor sees an unassigned patient, unassigned doctor sees rows, other patient attaches/lists, unassigned doctor lists |
| Patient repo applies the context as `admin`               | 6 failed: cross-patient read/list/update, dashboard assignment scoping, hospital filter, unassigned doctor                                                           |
| `submitRow` stops stamping `submitted_at`                 | 1 failed: `submit ... stamps submitted_at`                                                                                                                           |
| `classifyPgError` mapping removed (raw errors escape)     | 8 failed: duplicate race/concurrent/move-date, bad date, weight overflow, duplicate object key, FK and malformed-uuid patient creates                                |
| Dashboard pending count includes drafts                   | 1 failed: correct pending counts                                                                                                                                     |
| Rows listed oldest first                                  | 2 failed: own-rows and doctor chart newest-first                                                                                                                     |
| `DROP POLICY hda_patient_select` (V14 absent)             | 2 failed: affiliated hospital accepted on create and on edit                                                                                                         |
| Hospital lookup ignores the passed RLS context            | 2 failed: same two tests                                                                                                                                             |

### Fake vs. real PostgreSQL: open points (behavior NOT changed, fakes untouched)

1. **Doctor chart list.** The patient fake denies doctors `listPatients`; real V6
   `patients_doctor_select` lets a doctor list assigned patients (the dashboard
   relies on it). Real behavior is the intended one; the fake is only stricter.
2. **A patient can change its own `primary_doctor_id` / `procedure_hospital_id`.**
   `patients_patient_update` has no column restriction, and `primary_doctor_id`
   feeds the engagement-hospital rule, so a patient can point it at a doctor with
   different affiliations. Decide whether those columns should be admin-only
   (column-level grant or WITH CHECK).
3. **`fur_patient_update` WITH CHECK does not require `status = 'draft'`.** The
   adapter only writes `status` in `submitRow`, and the USING clause blocks edits
   to non-drafts, but the policy itself would allow a patient session to set
   `status` on a draft. The adapter does not do this; a SQL-injection or handler
   bug could.
4. **`existsByMaxId`** is RLS-scoped on the real database (the fake sees all
   rows). Only admin calls it, so behavior is equivalent today.
5. **Hospital resolution is not re-checked at submit.** An affiliation that is
   deactivated after the draft was created does not block submit (as in the fake).
6. **`setRlsContext` vs. `normalizeAuthorizerContext`.** Like auth, the new
   adapters call `setRlsContext` directly; the services already reject a
   patient/caregiver without a linked `patientId` before any query. (The strict
   normalizer question was later resolved; see "Resolved open items".)

### Sign-off needed (human review required before acceptance)

- **V14 `hda_patient_select`** (new RLS policy): patient/caregiver may SELECT
  only the affiliations of `patients.primary_doctor_id` for their own chart.
  SELECT only, no grant change.
- **RLS context threading through the hospital lookup** (`HospitalPort` /
  `HospitalLookup` signature change; context applied via the shared helper).
- **PHI-safe DB error mapping** (`DbConstraintError`): confirm no row value can
  reach logs or envelopes (messages are fixed strings; `detail` is dropped).
- **Real `patient` / `followup` adapters** (all SQL, `postopcare_app` only,
  `assertNotPrivileged` kept).
- Open point 2 above (patient may edit own `primary_doctor_id`), unchanged.
- (At the time of this pass the original five open items were untouched; they
  are now resolved, see "Resolved open items".)

## Dose + hospital repositories on real PostgreSQL (third pass)

`dose` (doctor review) and `hospital` (picker, detail, own affiliations) now have
real adapters (`functions/dose/adapters/pg.ts`, `functions/hospital/adapters/pg.ts`),
wired in each `factory.ts` only when `DATABASE_URL` is set (else the fail-fast
stubs stay). The `admin` domain, the Redis picker cache and the system-card poster
are untouched, as is the in-memory demo harness. Integration tests drive the real
handlers as `postopcare_app`: `integration/dose.integration.test.ts` (15) and
`integration/hospital.integration.test.ts` (14). No new migration (V15) was needed.

### Additional defects found and fixed

| #   | Defect                                                                                                                                                                                                   | Fix                                                                                                                                                       | Regression test                                                                                   |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| 8   | **A duplicate response would be a raw 500.** The `doctor_responses.follow_up_row_id` UNIQUE violation (two racing reviews) reached the handler as an unmapped pg error. The fake has no such constraint. | `submitReview` maps `DbConstraintError` outside the transaction: `unique` becomes 409 `CONFLICT`, FK/check/invalid input become 400. Fixed messages only. | `racy duplicate: the real UNIQUE violation surfaces as 409`; unit `DB constraint error mapping`   |
| 9   | **Concurrent reviews were not serialized.** Without a row lock, two reviews both pass the status guard; the loser only fails at the UNIQUE insert, after doing its writes.                               | `findRowForReview` uses `SELECT ... FOR UPDATE`; the second review waits, then sees `reviewed` and gets 409 from the status guard.                        | `row locking` (a second session's `FOR UPDATE NOWAIT` fails with 55P03); `two concurrent reviews` |

Both are found by reading the real constraints and policies rather than by a
failing run, so there were no failing first runs to record. The other real-DB
behaviors (RLS gating, append-only grants) already matched the fakes.

### Throw-after-write audit (clean)

`submitReview` throws only before any write (NOT_FOUND, CONFLICT status guard,
`responseExists` pre-check). The later failures are meant to abort the whole
review transaction and are proven to roll back (see atomicity tests). The system
card is posted after commit and its failure is swallowed. `getDoseChanges`,
`getResponse` and every hospital service are read-only. No change was needed.

### Do the tests actually fail when the logic is broken? (mutation checks)

Each mutation was applied temporarily, the relevant integration file was run, and
the file was restored byte-identical.

| Mutation                                                                         | Result                                                                                                  |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| a. dose adapter applies RLS context as `admin`                                   | 3 fail: unassigned doctor review, DB-side RLS rejection, isolation reads                                |
| b. transaction COMMITs even when the callback throws (not atomic)                | 1 fails: generic mid-review failure leaves partial writes                                               |
| c. `FOR UPDATE` removed                                                          | `row locking` fails. The concurrency outcome test still passes, because the UNIQUE backstop yields 409. |
| d. `DbConstraintError` mapping removed from `review-service.ts`                  | racy-duplicate test fails (500 instead of 409)                                                          |
| e. `AND status='pending'` in `markReviewed` and the service status guard removed | reviewed-row 409 test fails                                                                             |
| f1. picker drops `hda.status='active'`                                           | 4 hospital tests fail                                                                                   |
| f2. picker drops `h.status='active'` in SQL only                                 | still passes: the service also filters. With the service filter removed too, 4 fail.                    |
| f3. hospital adapter applies RLS context as `admin`                              | non-primary-doctor characterization fails                                                               |
| g. `DROP POLICY hda_patient_select` (local DB, restored in `finally`)            | patient `forPatient` test fails; `db:info` shows V1-V14 unchanged afterwards                            |

### Fake vs. real: open points (not decided here)

1. **`fur_doctor_update` covers all columns.** An assigned doctor can UPDATE lab
   values, `engagement_hospital_*`, `corrected_*`, `patient_id` and any status,
   outside the review path. Characterized: they can set `engagement_hospital_id`
   and move a row between ASSIGNED patients; moving to an unassigned patient is
   rejected by WITH CHECK. The review path itself (`markReviewed`) writes only
   `doctor_prescribed_doses, status, reviewed_at, reviewed_by`, so it cannot
   reassign hospital or patient (tested).
2. **`fur_doctor_select` shows DRAFT rows** to the assigned doctor; the status
   guard returns 409 for them.
3. **Assigned non-primary doctor with `forPatient`.** `hda_doctor_select` shows a
   doctor only their own affiliations, so such a doctor gets Virtual only. The
   fake returns the primary doctor's affiliations. No policy was added.
4. **Name ordering** uses `COLLATE "C"` to match the fake's code-point sort. A
   locale-aware sort is a product decision.
5. **`listDoctorAffiliations`** returns inactive affiliations too (as the fake
   does), ordered primary first, then name.
6. **Dose-change tie ordering** is `changed_at`, then canonical `DOSE_KEYS`
   order, then id (all changes in one review share `changed_at`).
7. Existing open decisions are unchanged: a patient can change their own
   `primary_doctor_id`; `fur_patient_update` WITH CHECK lacks `status='draft'`.

### Sign-off needed (human review required before acceptance)

- Dose review authorization/RLS path: one transaction under doctor RLS, with
  `FOR UPDATE` locking and the 409 mapping.
- Hospital picker's reliance on `hda_patient_select` (V14) and the doctor
  affiliation policies.
- The characterization findings above (doctor update scope, non-primary doctor).
- Migrations V15 (chat_mark_read authorization) and V16 (virus-scan release, scan_status guard) were added; item 3 may add more.

## Sign-off needed (open-items fix)

- **Item 4 (OTP rate limit):** new Lua script run against Redis in the auth
  adapter (`incrWithExpire`); changes abuse-control behavior (self-healing TTL).
  Auth is a human-sign-off area.
- **Item 5 (strict normalizer vs. new users):** security-sensitive (auth + RLS
  context). The design choice (keep the default strict, add an auth-only named
  opt-in for the unlinked `patient`, caregiver stays strict) was made on the
  user's behalf. Please confirm it and the guard test's allow-list.

- **Item 2 (virus-scan release path, V16):** new `SECURITY DEFINER` function
  `chat_release_message` (release only when all attachments are clean; callable
  by any app-role session, which is safe because the state it trusts, `scan_status`,
  can no longer be forged). Also a security finding that was fixed on the user's
  behalf: restrictive INSERT policies force `scan_status = 'pending'`, and UPDATE
  on `attachments` plus UPDATE/DELETE on `chat_attachments` are revoked from the
  app role (an admin session could previously mark uploads clean). Please confirm
  the revokes and that the scanner will use its own scoped role.
- **Item 1 (chat_mark_read authorization, V15):** authorization/RLS change in a
  `SECURITY DEFINER` function. Please review the visibility predicate against
  V11, the decision to reject (not ignore) a mismatched reader id, and the
  decision to exclude admins from read receipts (made on the user's behalf).
- **Item 3 (auth tables RLS, V17):** FORCE RLS on four tables, privilege
  revokes, an owner-role policy, and 13 `SECURITY DEFINER` functions. The
  choice to implement the safer design instead of accepting the exposure was
  made on the user's behalf. Please review: the own-row-only `users` policy,
  that `auth_create_identity` / `auth_find_*` / `auth_otp_find` remain callable
  with arbitrary ids pre-login (residual risk above), and that the owner policy
  is acceptable for the real Aurora owner role.
- **Gap 1, fifth pass (V23, patient INSERT guard):** `fur_patient_insert` WITH CHECK
  tightened (draft only, doctor/review/submit columns NULL). **Needs human
  sign-off (authorization/RLS).** Also please triage the five new open points in
  "Audit of other INSERT paths".
- **Summary of design choices made on the user's behalf:** **item 3** (V17 safer
  design) and **item 5** (strict default plus auth-only named opt-in). Items 1
  (reject mismatched reader, admins get no read receipts), 2 (revokes and
  `pending`-only inserts) and 4 (self-healing TTL) also include choices to
  confirm. All five items touch auth, RLS or grants and need human sign-off.

- **Item A, fourth pass (V18, patients admin-only columns):** new trigger
  `trg_patients_admin_only_columns` (authorization/RLS) plus an API guard and a
  403 mapping. Please confirm: admin-only is the right rule, that superuser/ops
  sessions without an admin context are also blocked, the string-based uuid
  comparison, and the open point about other patient-editable header fields.

- **Item B, fourth pass (V19, follow_up_rows patient update guard):** new trigger
  `trg_follow_up_rows_patient_guard`, tightened `fur_patient_update` WITH CHECK,
  and 403 mapping in the follow-up service. Please confirm: draft -> pending is the
  only allowed transition, the immutable column list, `submitted_at` required on
  submit, and the open point on patient INSERT.

- **Item C, fourth pass (V20, follow_up_rows doctor update guard):** new trigger
  `trg_follow_up_rows_doctor_guard`. Please confirm: the review columns are
  one-shot (pending -> reviewed only), `reviewed_by` and `corrected_by` must equal
  the session user, correction needs a non-blank reason and a fresh `corrected_at`,
  corrections are allowed on any status, and `corrected_*` cannot be written
  without a hospital change.

- **Item D, fourth pass (V21, doctors do not see draft rows):** `fur_doctor_select`
  and `fur_doctor_update` now require `status IN ('pending','reviewed')`. Please
  confirm: doctors never see drafts (not even a count), review of a draft changes
  from 409 to 404, and the dashboard hospital filter ignores draft-only engagements.

- **Item E, fourth pass (V22, assigned doctors read the primary doctor's active
  affiliations):** new SELECT-only policy `hda_assigned_doctor_select`. Please confirm:
  every assigned doctor (not only co-managing) may see the primary doctor's active
  affiliations including role text, and that this depends on V18 keeping
  `primary_doctor_id` admin-only.

### Stage 1 security changes (V25-V28), human sign-off required

Decisions made on the user's behalf as defaults; none is accepted until a human signs off.

- **V25, prescription amendment (relaxes the V20 doctor guard).** On a row that is
  `reviewed` before and after the UPDATE, a doctor may change `doctor_prescribed_doses`
  and nothing else (status, `reviewed_at`, `reviewed_by`, labs, hospital columns stay
  locked; the 16 V20 spoof checks still fail with 42501). The trigger cannot see sibling
  statements, so the dose service (`PUT /followup/rows/{id}/prescription`) appends the
  matching `dose_changes` rows in the same transaction. The residual gap (a raw doctor
  UPDATE of the doses alone left no `dose_changes` row) is CLOSED by V36 below.
  Rejected: a `prescription_amendments` table.
- **V26, admin-only patient header fields (extends V18).** `name`, `max_id`,
  `age_years`, `sex`, `date_of_operation`, `diagnosis`, `histopathology` and
  `anastomosis_type` change only in an admin session. The patient keeps `photo_url`,
  `contact_email`, `phone_number`, `whatsapp_number`, `reminder_preferences`,
  `reminder_opt_out` and `default_followup_hospital_id`. API: a non-admin change of
  those fields is 403 before any write (re-sending the same value is a no-op); DB
  trigger SQLSTATE 42501 is the backstop. Existing tests that edited `diagnosis` as a
  patient now use `phoneNumber`.
- **V27, `audit_auth_events`.** Append-only (app role has SELECT and INSERT only; V2
  default privileges are revoked explicitly), insert allowed in any role context
  (pre-login events), readable by admin only. No PHI: event type, opaque ids, hashed
  subject reference.
- **V28, admin onboarding SECURITY DEFINER functions** (`admin_create_user`,
  `admin_link_patient_user`, `admin_assign_doctor`). Each refuses unless
  `app_current_role() = 'admin'` (42501); EXECUTE revoked from PUBLIC, granted to the app
  role; search_path pinned. Deviations from the plan, for review: `admin_link_patient_user`
  takes a `display_name` parameter (so the definer does not read `patients`);
  `admin_create_user` also creates the sms identity when a phone is given (otherwise the
  doctor could not sign in by OTP); a `dpa_owner_all` policy lets the definer insert
  into `doctor_patient_assignments` under FORCE RLS. Residual risk: a compromised API
  holding an admin session context can create admin accounts.
- **42501 to 403 mapping.** The dose adapter now classifies 42501 as `DbPermissionError`
  and the dose and attachment services return 403 (was 500). The dose atomicity
  integration test that expected 500 for a DB-side RLS rejection now expects 403.
- **V35, `care_team_doctors(patient_id)` (new SECURITY DEFINER read), human sign-off
  required.** Returns `doctor_id`, `display_name`, `is_primary`, `hospital_id`,
  `hospital_name` for the active doctors on a patient's care team (primary or assigned),
  with the doctor's primary active affiliation. Caller must be an active admin, the
  patient's own patient/caregiver session, or a doctor on that care team; anything else
  is 42501. No email or phone is returned, and `users` stays self-read only. EXECUTE is
  revoked from PUBLIC and granted to the app role; search_path pinned. Used by
  `GET /patients/{id}/care-team`.
- **V36, dose-history guard (closes the V25 residual gap), human sign-off required.** A
  DEFERRABLE INITIALLY DEFERRED constraint trigger on `follow_up_rows` (AFTER UPDATE OF
  `doctor_prescribed_doses`). At COMMIT, for a doctor session, every dose key whose value
  differs from its baseline (previous prescription, else the patient-reported value)
  needs a `dose_changes` row for that row, key and new value, `changed_by` = the session
  user and `xmin` = the current transaction (`changed_at` is client-supplied, so it is not
  used). Violation: 42501, constraint `follow_up_rows_dose_history_required`. A review
  that prescribes exactly the reported doses needs no row. The API review and amend paths
  already insert the rows first, so they are unchanged.
- **V37, range CHECKs (`NOT VALID`), human sign-off required.** `patients.date_of_operation`
  and `follow_up_rows.pp_date` between 1900-01-01 and 2100-12-31; `patients.age_years`
  between 0 and 120. `NOT VALID` so an existing out-of-range legacy row does not break the
  migration; new writes are checked. The no-future-date rule stays in the API
  (`checkIsoDate` in `@postopcare/common`), because `NOW()` is not immutable.
- **Chat thread route, human sign-off required.** `POST /chat/threads/{patientId}/care-team`
  creates the caller's own `patient_care_team` thread on demand. Only the patient/caregiver
  whose session `patientId` matches may call it (others 403) and the patient must have a
  primary doctor (else 409). No policy change: `ct_patient_insert` already allows it.
- Process note: V27 was edited once (adding the REVOKE) after being applied to the local
  dev database moments earlier, followed by `flyway repair` on that database. It had not
  been applied anywhere else.

### Stage 1 real adapters (FEAT-002, V29), human sign-off required

- **V29, user-lookup SECURITY DEFINER functions** (`admin_get_user_role`,
  `admin_list_doctors`, `care_team_user_ids`). Since V17 the app role reads only its own
  `users` row, so the affiliation endpoint, the admin doctor list and the chat/notification
  fan-out could not resolve other users. Each function checks the caller inside (42501):
  the first two admin only; `care_team_user_ids(patient)` admin, the patient's own
  patient/caregiver session, or the patient's primary or assigned doctor. It returns
  `(user_id, role)` pairs only. EXECUTE revoked from PUBLIC, granted to the app role,
  search_path pinned.
- **Trusted system context.** Reminder cancellation (patients have SELECT only on
  `milestones`/`reminder_schedules`), the milestone evaluator, the notification dispatcher
  and system cards run under an admin RLS context whose user id is the seeded system admin
  (the services pass the literal `'system'`, mapped to that UUID in the pg adapters).
  System cards go only through `chat_post_system_card` (V24).
- **Card and notification content.** Follow-up cards carry the pp_date and hospital name
  only; dose cards are generic text plus a link to the row (no drug names or values).
  In-app notification payloads are event id, patient id, row id and a deep link.
- **LOCAL_DEV_OTP=1** switches OTP login to the fixed code 424242 with a no-op SMS gateway.
  It is ignored when `NODE_ENV=production`. Local use only.
- Local limits: only the in-app channel exists locally (SMS, WhatsApp, email and the
  evaluator's SMS/WhatsApp enqueue are no-ops until Stage 2).

### Stage 1 real-stack server (FEAT-003), human sign-off required

- **Session resolution.** `apps/api/realstack/server.ts` resolves the principal only from
  the real `session:{token}` Redis entry. There is no `dev:` token path. `GET /events`
  (SSE) also accepts `?token=` because `EventSource` cannot set headers; the token then
  appears in the request URL, so this is local only.
- **Startup guard.** The server refuses to start without `DATABASE_URL` and `REDIS_URL`,
  or if `assertNotPrivileged` fails for the app connection.
- **Local upload PUT.** `PUT /local-storage/<key>` has no bearer auth (like a presigned S3
  URL). It is accepted only for a key with a pending Redis upload intent, a matching
  Content-Type, and at most 20 MB; keys are contained to `STORAGE_DIR` (traversal rejected).
- **Scanner DB writes use a privileged connection.** The app role cannot UPDATE
  `attachments` (V16), so the local scanner updates `scan_status` through `PG_ADMIN_URL` /
  `SCANNER_DATABASE_URL`. This stands in for the scoped scanner service role and is used
  only inside the real-stack server's scan step. Scan runs after confirm, not before.
- **CORS.** No wildcard; only origins in `CORS_ORIGINS` (default `http://localhost:5173`).
- **Chat writes** (`POST /chat/threads/{id}/messages`, `.../read`) reuse the existing
  services and RLS; SSE frames carry ids and flags only.

## Resolved (fifth pass, gap 1): patient INSERT of follow_up_rows (V23)

**Requires human sign-off (authorization/RLS).** Decision made on the user's behalf.

- `fur_patient_insert` WITH CHECK now also requires `status = 'draft'` and
  `doctor_prescribed_doses`, `reviewed_at`, `reviewed_by`, `corrected_by`,
  `corrected_at`, `correction_reason`, `submitted_at` all NULL (plus the existing
  role and own-`patient_id` checks). An INSERT has no OLD row, so a policy
  suffices; no trigger. Violations are SQLSTATE 42501, which `guarded` maps to
  `DbPermissionError` and the service to 403. Doctors still cannot insert; admin is
  unchanged. Submit still goes through the V19 draft -> pending UPDATE.
- Tests: integration (raw INSERT forgeries for patient and caregiver rejected,
  clean draft allowed, doctor denied, admin unchanged, API create stores a clean
  draft even with forged body fields, adapter forged insert -> `DbPermissionError`);
  unit (fake models the policy; 10 forgeries -> 403, normal create -> 201).
- Mutation check: policy reverted to the V5 form: 20 integration tests fail;
  fake guard made a no-op: 10 unit tests fail. Both restored.

### Audit of other INSERT paths (fifth pass; recorded here, RESOLVED in the sixth pass below)

Verified by real tests (characterization in `followup.integration.test.ts`, "audit")
and by reading policies/grants. New open points, each needing a decision and sign-off:

1. **RESOLVED (V24).** **`chat_messages` system-card injection (cm_system_insert, V12).** The policy has
   no role or thread check, so any session, including a patient, can insert
   `sender_role='system'`, `sender_user_id NULL` into ANY thread (tested: a patient
   injected a card into another patient's thread). Recommended fix: restrict
   `cm_system_insert` to a trusted path (a SECURITY DEFINER `chat_post_system_card()`
   function, or a dedicated DB role), and drop the direct INSERT policy.
2. **RESOLVED (V24).** **`chat_messages` sender_role / flags (cm_patient_insert, V11).** Not pinned: a
   patient can post as `sender_role='doctor'`, and can set `urgency_flag` and
   `is_released=FALSE` (tested). Recommended: WITH CHECK `sender_role` equals the
   session role and `is_released = TRUE` (urgency is patient-chosen by design).
   `cm_doctor_insert` has the same sender_role gap for doctors (read, not tested).
3. **RESOLVED (V24).** **`notifications_insert` WITH CHECK (true) (V9).** Any session can create a
   notification for any user (tested: a patient notified a doctor). Recommended:
   route inserts through a trusted dispatcher role/function; at least restrict to
   `user_id = app_current_user_id()` or admin/system.
4. **RESOLVED (V24).** **`attachments` (att_patient_insert, V7).** `scan_status` is forced to `pending`
   (V16, tested), but `uploaded_by` is not pinned to the caller and attachments may
   be added to the patient's own already submitted or reviewed row (tested).
   Recommended: require `uploaded_by = app_current_user_id()` and parent row
   `status = 'draft'` if post-submit uploads are not intended.
5. **RESOLVED (V24).** **`chat_attachments` (catt_insert, V11).** WITH CHECK is only
   `message_id IN (SELECT id FROM chat_messages)`, with no ownership or role check,
   so any session that can see a message could attach to it (read from the policy,
   not tested). Recommended: require the parent message's `sender_user_id` to be the
   caller. V16 already forces `scan_status = 'pending'`.

- Checked and OK (tested): `chat_threads` (a patient cannot create
  `doctor_internal_consult` or a thread for another patient: no
  `ct_*` insert policy other than `ct_patient_insert`, which pins `thread_type` and
  `patient_id`); `milestones` and `reminder_schedules` (INSERT only for assigned
  doctors/admin; a patient is denied with 42501).

## Resolved (sixth pass): INSERT-forgery gaps (V24)

**Needs human sign-off (RLS, SECURITY DEFINER).** The user approved fixing all five with
the recommended fixes. Migration `V24__insert_forgery_guards.sql` (V7/V9/V11/V12 untouched).
All violations raise SQLSTATE 42501 (-> DbPermissionError -> 403 where an API path exists).

1. **System cards.** `cm_system_insert` dropped. Cards go through the SECURITY DEFINER
   `chat_post_system_card(thread, body, linked_row)`, which requires an `admin`
   session (the context `postSystemCard` already uses), an existing thread, and a
   linked row of the same patient. Direct system INSERTs fail for patient, doctor and admin.
   The chat Lambda's real `insertSystemCard` adapter is still a stub; it must call this function.
2. **Sender role.** `cm_patient_insert`: `sender_role` = session role and `is_released = TRUE`;
   `cm_doctor_insert`: `sender_role = 'doctor'`. `urgency_flag` stays patient-chosen.
   Note: a patient session cannot read its own unreleased message (`cm_patient_select`),
   so the held-for-scan flow for patient messages was already not workable from a
   patient session. When the real chat adapter is built, it needs a trusted path
   for held messages (not a patient INSERT with `is_released = FALSE`).
3. **Notifications.** `notifications_insert`: `user_id = caller` or admin. The dispatcher
   must run as admin (or a later dedicated definer function) to notify other users.
4. **Attachments.** `att_patient_insert`: `uploaded_by = caller` and parent row `status = 'draft'`
   (user decision: no post-submit uploads).
5. **Chat attachments.** `catt_insert`: parent message `sender_user_id = caller`.

- Tests: the fifth-pass "GAP" characterization tests in `followup.integration.test.ts`
  now assert rejection (42501) and the legitimate paths (own role, own notification,
  admin notification, draft upload, own-message attachment, system card via function as admin).
  `chat-release-scan.integration.test.ts` now uploads to a draft row.
- Mutation check: each of the five policies reverted in turn (system policy recreated,
  sender_role/is_released unpinned, doctor sender_role unpinned, `WITH CHECK (true)`,
  attachments old form, catt old form): each time 1 integration test failed. All restored.

## Self-onboarding with admin approval (V30-V32)

Patients and doctors now sign up themselves (phone OTP, `signupRole` `patient` or `doctor`) and an
admin approves or rejects them in a review queue. The decisions below were taken on the user's
behalf and need human confirmation.

- **D1. Connecting to a searched doctor links immediately, no doctor acceptance.** Both sides are
  already admin-vetted, and the patient starting the link is the consent that exposes the chart to
  that doctor. An acceptance step would need a request table, a doctor inbox and notifications that
  were not requested. Guard rails: one primary doctor only (a second connect is 409 `CONFLICT`, via
  23505 `patient_primary_doctor_set`); the doctor must be active with an active affiliation;
  `patient_connect_doctor` inserts `doctor_patient_assignments` and sets `patients.primary_doctor_id`
  so every existing doctor RLS policy applies unchanged. Several doctors per patient stay possible
  because the assignments table holds N rows.
- **D2. Doctor choice happens after approval only.** A pending patient cannot see doctors, so
  search and connect need an active account. The review queue checks eligibility (profile, hospital,
  phone), not the doctor choice.
- **D3. Duplicates and rate limits.** Same phone cannot duplicate (`UNIQUE (provider,
provider_subject)`). Same MAX ID is 409 `CONFLICT` (`field: maxId`). The queue flags soft
  duplicates (same name and operation date, or same name and hospital for doctors) but never
  blocks. New-account creation is capped per hour (`SIGNUP_MAX_PER_HOUR`, default 30, 429), re-apply
  is capped at 5 per 24h per user, and doctor search needs 2 or more characters and returns at most
  20 rows.
- **D4. Existing users stay `active`.** No data migration of `users.status`. V31 only backfills one
  baseline `user_status_history` row per existing user.

Residual risks: the doctor search is a name directory visible to any active patient (name and
hospital only); a rejected user keeps a session but the fail-closed gate blocks all PHI tables;
`user_status_history` rows cannot be deleted, so test runs leave rows behind; the rejection reason is
free text written by an admin and shown to the applicant, and it is never logged;
`auth_create_user` was dropped by V34 once the adapter switched to `auth_signup_user`.
Evidence: `self-onboarding-rls.integration.test.ts`, `self-onboarding-api.integration.test.ts` and
the Playwright journeys in `e2e/tests/self-signup.spec.ts` (approve and connect, doctor sign-up and
visibility, reject with reason then re-apply).

Human sign-off needed (auth/RLS/PHI), all part of this feature: V30 (new `user_status` values),
V31 (`user_status_history`, restrictive `*_active_gate` policies, doctor gate on `patients`, relaxed
V18/V26 header triggers for `pending_review` and `rejected` patients), V32 (SECURITY DEFINER
functions `auth_signup_user`, `onboarding_*`, `doctor_submit_profile`, `admin_list_review_queue`,
`admin_review_user`, `patient_search_doctors`, `patient_connect_doctor`, and the temporary role switch
inside `patient_connect_doctor`), `assertAccountActive` and the account-status gate in the followup,
dose, chat, milestone and patient adapters, the `signupRole` input on `POST /auth/otp/verify`, the
placeholder chart created at signup, and decisions D1 to D4.

**Lab-report viewer (signed GET, no migration).** `GET /followup/rows/{id}/attachments/{attachmentId}/url`
reads the row and its attachments under the existing RLS (V7 `att_patient_select`, `att_doctor_select`
joined through `doctor_patient_assignments`, plus the V21 non-draft rule and the account-status gates), so
the owner patient/caregiver and assigned doctors are allowed. Everything else, including admin, gets 403
`FORBIDDEN` (an invisible row is not distinguished from a missing one). `pending` returns 409
`ATTACHMENT_PENDING_SCAN`, `quarantined` returns 403 `ATTACHMENT_QUARANTINED`; only `clean` yields a URL
(TTL 300 s). Each issue appends `LAB_REPORT_VIEW_URL_ISSUED` to `audit_auth_events` with opaque ids only
(`rowId`, `attachmentId`, `role`, `disposition`; no filename, no URL) and fails closed if the audit write fails.
The local file route (`GET /local-files/view`) verifies an HMAC-SHA256 token over key, content type,
filename, disposition and expiry (constant-time compare), enforces the `patients/*/rows/*/*` key shape,
rejects traversal and the quarantine directory, and replies with `nosniff`, `no-store` and `inline`.
Sign-off needed: the authorization and audit design above, the 403-for-missing-row choice, and that the
signed URL is a bearer capability valid for 5 minutes. `presignS3Get` is a dependency-free SigV4 signer;
the real S3 adapter that calls it is Stage 2 and is untested against AWS.
Tests: `apps/api/functions/followup/__tests__/attachment-view.test.ts`,
`apps/api/integration/followup.integration.test.ts`, `apps/api/integration/realstack.integration.test.ts`,
`e2e/tests/stage1.spec.ts`.

## Not done / out of scope

- **Stage 1 (local real stack, `npm run stack`):** the auth, patient, followup, dose,
  hospital, chat, notification, milestone and admin domains run on real
  Postgres (RLS, `postopcare_app`) and Redis. Uploads use the local filesystem
  with an EICAR check, realtime uses SSE, and `npm run test:e2e` (Playwright)
  covers onboarding, submit + upload, review/prescribe, response, chat and
  notifications. Still stubbed (Stage 2): SMS/WhatsApp/email delivery,
  Google/X OAuth, Secrets Manager, S3, DynamoDB, ClamAV, the API Gateway
  WebSocket and the SQS channel queues. The fixed dev OTP (424242) works only
  with `LOCAL_DEV_OTP=1` outside production.
- **Human sign-off still required for Stage 1** (auth/RLS/grants): V25 (doctor
  update guard relaxed), V26 (admin-only header fields), V27 (audit table
  grants), V28 (SECURITY DEFINER admin functions), the 403 error mapping change,
  real-stack session resolution from Redis, the local OTP switch, and the
  care-team read (now the V35 definer function), V36, V37 and the on-demand chat thread
  route.
  Self-onboarding (V30-V32, status gate, signup role, definer functions) is listed in full in
  the section above.
- The audit writer (DynamoDB) and secrets provider are still stubs; the
  integration test substitutes an in-memory audit sink.
- In a deployed Lambda the real adapters activate only when `DATABASE_URL` /
  `REDIS_URL` are set. Resolving DB credentials from Secrets Manager is not done.

**Self-onboarding, FEAT-001 (V30-V32) - needs human sign-off (auth/RLS).** Decisions taken on the
user's behalf: D1 connecting to a searched doctor links immediately (one primary doctor, second
connect is 23505 `patient_primary_doctor_set`); D2 doctor choice only after admin approval; D3 soft
duplicate flag, MAX ID uniqueness and rate limits; D4 existing users stay `active`. V31 adds the
append-only `user_status_history` (triggers also block the superuser), restrictive
`*_active_gate` policies on the PHI tables (fail-closed), a doctor-only gate on `patients`, and
relaxes the V18/V26 triggers so a `patient` may edit the header fields and `procedure_hospital_id`
only while `pending_review` or `rejected` (`primary_doctor_id` stays admin-only). V32 adds the
SECURITY DEFINER functions; `patient_connect_doctor` switches `app.current_role` to admin for one
UPDATE inside the function and restores it. V34 drops the legacy `auth_create_user` (V17), which
created an ACTIVE patient pre-login and so bypassed the admin review; the adapter uses
`auth_signup_user` (V32), and the V32 comment saying it is not dropped is superseded by V34. The
`auth_*` function count is now 13.
V33 adds `patients_patient_status_gate` (RESTRICTIVE): patient/caregiver sessions need status
`active`, `pending_review` or `rejected` on `patients`; disabled/pending_verification see and write
nothing, and the patient service mirrors it in the API layer. Triggers on `patients` are only
`updated_at` and the V18/V26 guards, none records the actor role, so the temporary admin role
switch in `patient_connect_doctor` leaves no wrong-actor audit data (sign-off item).
Tests: `apps/api/integration/self-onboarding-rls.integration.test.ts`.
