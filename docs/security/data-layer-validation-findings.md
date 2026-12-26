# Data-layer validation — findings

**What this is.** The first time the platform's migrations and auth code ran
against a **real PostgreSQL 16 + Redis** (docker-compose, local). Until now
everything was verified only against in-memory fakes. Reproduce with:

```sh
npm run db:up && npm run db:migrate   # Postgres 16 + Redis, apply V1–V13
npm run test:integration              # 32 tests: RLS invariants + auth end-to-end
```

**Status:** awaiting human sign-off (conventions.md: auth, authorization/RLS and
grants need sign-off before acceptance). Nothing here has been applied to a
shared environment.

## Result

- **V1–V12 apply cleanly** on PostgreSQL 16.16. (WP 0.4 "apply" DoD retired.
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

## Open items needing a decision (not changed)

1. **`chat_mark_read()` has no authorization check.** It is `SECURITY DEFINER`
   (bypasses RLS) and accepts any message id and any reader id, so any caller
   can append any reader to any message, including another patient's. Integrity
   of read receipts only (it appends; it reveals nothing), but it is an
   authorization gap. Needs a new migration to add membership checks.
2. **Virus-scan release path.** After V13 the app role cannot `UPDATE
chat_messages`, which is how the (not yet written) virus-scan adapter would set
   `is_released = TRUE`. It needs a narrow `SECURITY DEFINER` function that can
   only release a message whose attachment is `clean`.
3. **`users` / `auth_identities` / `auth_sessions` / `otp_challenges` have no
   RLS**, so the app role can read every user's phone and email. Probably
   intentional (login reads them before any user context exists), but it widens
   the blast radius of any SQL-injection or handler bug. Decide: accept, or move
   auth lookups behind `SECURITY DEFINER` functions.
4. **OTP send rate limit is not atomic** (`INCR` then `EXPIRE`). A crash between
   the two leaves a counter with no TTL and blocks that phone permanently.
   Fix with a single Lua/`SET NX EX` step.
5. **Strict RLS normalizer vs. new users.** `normalizeAuthorizerContext` rejects
   a patient with no `patientId`, but a brand-new SMS user is exactly that. The
   auth adapter bypasses the normalizer deliberately; other domains must not.

## Not done / out of scope

- Real adapters exist **only for the auth domain** (DB + Redis). The other 10
  domains still use not-wired stubs. Their repositories are the next big piece.
- The audit writer (DynamoDB) and secrets provider are still stubs; the
  integration test substitutes an in-memory audit sink.
- In a deployed Lambda the real adapters activate only when `DATABASE_URL` /
  `REDIS_URL` are set. Resolving DB credentials from Secrets Manager is not done.
