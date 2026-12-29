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

## Open items needing a decision (not changed)

(Items 1, 2, 3, 4 and 5 are all in "Resolved open items" above. None of the
original five remain open.)

- Hospital picker's reliance on `hda_patient_select` (V14) and the doctor
  affiliation policies.
- The characterization findings above (doctor update scope, non-primary doctor).
- Migrations V15 (chat_mark_read authorization) and V16 (virus-scan release, scan_status guard) were addedand V17 (auth tables RLS + definer functions) were added.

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
- **Summary of design choices made on the user's behalf:** **item 3** (V17 safer
  design) and **item 5** (strict default plus auth-only named opt-in). Items 1
  (reject mismatched reader, admins get no read receipts), 2 (revokes and
  `pending`-only inserts) and 4 (self-healing TTL) also include choices to
  confirm. All five items touch auth, RLS or grants and need human sign-off.

## Not done / out of scope

- Real adapters exist for **auth** (DB + Redis), **patient** and **followup**
  (DB + hospital lookup), **dose** and **hospital**. The other 6 domains still use not-wired stubs. S3, the
  upload-intent cache, the reminder canceller and the system-card poster in
  `followup` are still stubs.
- The audit writer (DynamoDB) and secrets provider are still stubs; the
  integration test substitutes an in-memory audit sink.
- In a deployed Lambda the real adapters activate only when `DATABASE_URL` /
  `REDIS_URL` are set. Resolving DB credentials from Secrets Manager is not done.
