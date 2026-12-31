# Local real stack

`npm run stack` runs the API and the SPA against a **real PostgreSQL 16 (RLS) and
Redis**, with no AWS. It is separate from the in-memory demo (`npm run demo`,
`apps/api/harness`), which keeps running on fakes.

## Prerequisites

- PostgreSQL 16 and Redis reachable locally (defaults: `localhost:5432`, `localhost:6379`).
- Flyway migrations applied up to the latest `V*` in `db/sql/`, and the
  `postopcare_app` role given a login (`db/local/app-login.sql`).
  Example (plain `docker run`; set `NET` to the Docker network of your Postgres
  container and use its container name in the URL):

  ```sh
  docker run --rm --network "$NET" \
    -v "$PWD/db/sql:/flyway/sql:ro" -v "$PWD/db/flyway.conf:/flyway/conf/flyway.conf:ro" \
    -e FLYWAY_URL=jdbc:postgresql://<postgres-container>:5432/postopcare \
    -e FLYWAY_USER=postopcare_master -e FLYWAY_PASSWORD=local-dev-only \
    flyway/flyway:10 -configFiles=/flyway/conf/flyway.conf migrate
  ```

## Run

```sh
npm run stack            # build api + web, seed, serve on PORT (default 8080)
PORT=8098 npm run stack
```

Environment (defaults shown; override as needed):

| Variable              | Default                                                                 | Purpose                                                                                                                           |
| --------------------- | ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`        | `postgres://postopcare_app:local-dev-only@localhost:5432/postopcare`    | App connection. Must be the non-privileged `postopcare_app` role; the server refuses to start otherwise.                          |
| `PG_ADMIN_URL`        | `postgres://postopcare_master:local-dev-only@localhost:5432/postopcare` | Superuser. Used only by the seed and by the local virus-scan status writes (the app role cannot UPDATE `attachments` since V16).  |
| `REDIS_URL`           | `redis://localhost:6379`                                                | Sessions, OTP, rate limits, upload intents.                                                                                       |
| `STORAGE_DIR`         | `.local-storage`                                                        | Uploaded files. Quarantined files go to `<STORAGE_DIR>-quarantine`.                                                               |
| `PORT`                | `8080`                                                                  | HTTP port.                                                                                                                        |
| `SIGNUP_MAX_PER_HOUR` | `30`                                                                    | Cap on NEW accounts created per hour through self sign-up (429 `RATE_LIMITED` when exceeded; existing accounts can still log in). |
| `CORS_ORIGINS`        | `http://localhost:5173`                                                 | Allowed cross-origin callers (Vite dev). No wildcard.                                                                             |

## Seeded accounts

`seed` is idempotent (safe to run on every start). Login is by SMS OTP; with
`LOCAL_DEV_OTP=1` (set by `npm run stack`, ignored when `NODE_ENV=production`) the
code is always **424242** and no SMS is sent.

| Role    | Phone           | Notes                                                                                           |
| ------- | --------------- | ----------------------------------------------------------------------------------------------- |
| Admin   | `+919999900101` |                                                                                                 |
| Doctor  | `+919999900102` | Primary doctor of the seeded patient; affiliated to both seeded hospitals (General is primary). |
| Patient | `+919999900103` | Chart `LOCAL-0001`, assigned to the seeded doctor.                                              |

Seeded hospitals: `LOCALGEN` (Local General Hospital), `LOCALSPC` (Local Specialty
Centre), plus the system Virtual Hospital from V8.

## How it works locally

- **Auth**: the real auth handler issues `session:{token}` in Redis; the server
  resolves the principal only from that entry. There is no `dev:` token path.
- **Uploads**: presign returns `PUT <base>/local-storage/<key>`. The PUT is
  accepted only for a key with a pending upload intent (Redis, TTL) and a
  matching Content-Type, max 20 MB. After confirm, a local scanner flags the
  EICAR test string and moves the file to the quarantine directory; other files
  become `clean`.
- **Viewing reports**: `GET /followup/rows/{id}/attachments/{attachmentId}/url`
  (optional `?disposition=attachment`) returns a 5-minute signed URL
  `<base>/local-files/view?...` for a `clean` file; `pending` gives 409
  `ATTACHMENT_PENDING_SCAN`, `quarantined` gives 403 `ATTACHMENT_QUARANTINED`.
  The route checks an HMAC token (secret: `LOCAL_FILE_SIGNING_SECRET`, at
  least 16 chars; default is random per process, so links die on restart),
  serves only from `STORAGE_DIR` (never the quarantine dir, traversal refused)
  and sets `Content-Disposition`, `nosniff` and `no-store`. Each issue writes a
  `LAB_REPORT_VIEW_URL_ISSUED` row to `audit_auth_events` (ids only). The patient
  (upload page, response detail) and the doctor (Post-Op Orders page) open
  reports in an in-app viewer; on narrow screens a new tab opens instead. The
  demo harness serves a sample PDF for a seeded clean report on the pending row.
- **Realtime**: `GET /events` is a Server-Sent-Events stream (`Authorization`
  header, or `?token=` for `EventSource`). Chat pushes frames with ids only, no
  message text. Chat writes: `POST /chat/threads/{id}/messages`, `POST /chat/threads/{id}/read`.
- **Notifications**: submitting a row and a doctor review create in-app
  notifications (`GET /notifications`, `PATCH /notifications/{id}/read`).
- **Milestone evaluator** runs in-process every 60 s.

## Still stubbed (Stage 2)

SMS/WhatsApp/email delivery, Google/X OAuth, Secrets Manager, S3 (replaced by the
filesystem), ClamAV (replaced by the EICAR check), DynamoDB, API Gateway WebSocket
(replaced by SSE), and the SQS channel queues.

## Self sign-up and review queue

New users sign up on the welcome screen by choosing "I am a patient" or "I am a doctor" and
verifying their phone with an OTP. They land on an application screen (`/#/application`) where
they fill in their details; every other portal route and the PHI tables stay closed (API 403 and
RLS) until an admin approves. Admins work the queue at `/#/admin/review` (Pending and Rejected tabs):
approve, or reject with a required reason that the applicant sees and can fix before re-applying
(5 re-applies per 24h). After approval a patient finds a doctor by name at `/#/app/find-doctor` and
connects. Seeded and admin-created accounts are unaffected (they stay `active`).

Self-onboarding needs migrations V30-V32. Apply them to the shared dev database with the flyway
docker command (not `npm run db:migrate`, which belongs to another compose project):

```sh
NET=$(docker inspect postopcare-postgres --format '{{range $k,$v := .NetworkSettings.Networks}}{{$k}}{{end}}')
docker run --rm --network "$NET" -v "$PWD/db/sql:/flyway/sql:ro" \
  -v "$PWD/db/flyway.conf:/flyway/conf/flyway.conf:ro" \
  -e FLYWAY_URL=jdbc:postgresql://postopcare-postgres:5432/postopcare \
  -e FLYWAY_USER=postopcare_master -e FLYWAY_PASSWORD=local-dev-only \
  flyway/flyway:10 -configFiles=/flyway/conf/flyway.conf migrate
```

## End-to-end tests (Playwright)

```sh
npm install
npx playwright install chromium   # once
npm run test:e2e
```

Playwright (`e2e/`) starts `npm run stack` itself on port 8099 (it never reuses a
running server) with `OTP_SEND_MAX_PER_HOUR=1000` and `SIGNUP_MAX_PER_HOUR=1000`, so Postgres and Redis must be
up and migrated as described above. The serial spec `e2e/tests/stage1.spec.ts`
onboards a patient with a unique phone and record number per run, then covers
patient submit + upload, doctor review/prescribe/reply, the patient response,
chat both ways and notifications. `e2e/tests/self-signup.spec.ts` covers the self sign-up
journeys: patient sign-up, approval, find and connect a doctor, submit a row; doctor sign-up,
approval and seeing a connected patient; reject with a reason, edit and re-apply. Test output goes to `e2e/test-results/`.

## Demo videos

```sh
npm run demo:videos
```

Records six standalone videos into `demo-videos/` from the real UI with Playwright video,
using the same stack setup as the e2e suite (port 8099, `OTP_SEND_MAX_PER_HOUR=1000`,
`SIGNUP_MAX_PER_HOUR=1000`). Sources are `e2e/demo/`; the regression suite is unaffected.
Phones and names are fresh per run. Existing users use the plain Sign in screen (no role
choice); new accounts use Create account, then `Sign up as Patient` or `Sign up as Doctor`.

Form factors:

- Patient and doctor clips use the phone form factor: Playwright `devices['iPhone 13']`
  (390x664 CSS viewport, DPR 3, `isMobile`, `hasTouch`; video size = viewport).
- The admin console is website-only, so admin clips record in a 1280x800 desktop window. That is
  why the self-onboarding journey is split: `self-onboarding.mp4` (phone: applicants sign up,
  the rejected applicant re-applies) and `self-onboarding-admin.mp4` (desktop: the admin reviews).

Check the output size with
`ffprobe -v error -select_streams v:0 -show_entries stream=width,height -of csv=p=0 demo-videos/<name>.mp4`
(no host ffmpeg? use
`docker run --rm -v "$PWD/demo-videos:/v:ro" --entrypoint ffprobe linuxserver/ffmpeg -v error -select_streams v:0 -show_entries stream=width,height -of csv=p=0 /v/<name>.mp4`).
Phone videos print `390,664`; `admin.mp4` and `self-onboarding-admin.mp4` print `1280,800`.

- `self-onboarding` (phone): patient and doctor sign up (pending state); the rejected applicant
  sees the reason, corrects and re-applies.
- `self-onboarding-admin` (desktop): the admin approves the patient and doctor, rejects a third
  applicant with a reason, then approves the re-application.
- `connect-doctor`: the approved patient searches the approved doctor by name and connects;
  the doctor (now active) sees the patient.
- `admin` (desktop): doctor accounts, hospital registry (adds a hospital, deactivate/activate), admin-led
  patient onboarding.
- `patient`: the onboarded patient submits a follow-up with a PDF lab report and chats, then
  (after the doctor video's review) sees the notification, response and dose change, opens their
  report in the in-app viewer, chats, Care Team and Profile.
- `doctor`: dashboard, notification, Post-Op Orders, opens the PDF in the viewer, adjusts a dose
  with a reason, replies, chats.

Videos made of several sessions are clips joined at the end. At phone width the report viewer
opens PDFs in a new tab, so the clips show that tab opening rather than an embedded viewer; all
clips run in the headless shell. On macOS the recorder holds a `caffeinate -d` assertion because
Chromium stalls when the display sleeps. Captions sit at the bottom, just above any fixed bottom
bar, and the cursor centres each target so captions do not cover it. Output is H.264 MP4 when an
encoder is found: `FFMPEG=/path/to/ffmpeg`, `ffmpeg` on PATH, or the `linuxserver/ffmpeg`
Docker image if pulled (override with `FFMPEG_DOCKER_IMAGE`). Without one, single-clip videos
are WebM and multi-clip videos are `<name>-1.webm`, `<name>-2.webm`, ... `demo-videos/` is
git-ignored.

### Recording on a clean dataset

The admin review queue lists every pending applicant in the database, so recording against a DB
used by earlier runs shows their leftover applicants. Record against a fresh database on the
same Postgres instead (here `postopcare_demo`; the example uses a container named
`postopcare-postgres` with the local superuser `postopcare_master`):

```sh
# 1. Fresh database (drop it first to re-record from scratch).
docker exec postopcare-postgres psql -U postopcare_master -d postgres \
  -c 'DROP DATABASE IF EXISTS postopcare_demo' -c 'CREATE DATABASE postopcare_demo'

# 2. Apply all migrations to it (same flyway command, URL pointed at the new DB).
NET=$(docker inspect postopcare-postgres --format '{{range $k,$v := .NetworkSettings.Networks}}{{$k}}{{end}}')
docker run --rm --network "$NET" \
  -v "$PWD/db/sql:/flyway/sql:ro" -v "$PWD/db/flyway.conf:/flyway/conf/flyway.conf:ro" \
  -e FLYWAY_URL=jdbc:postgresql://postopcare-postgres:5432/postopcare_demo \
  -e FLYWAY_USER=postopcare_master -e FLYWAY_PASSWORD=local-dev-only \
  flyway/flyway:10 -configFiles=/flyway/conf/flyway.conf migrate

# 3. Record with the stack pointed at it (seed runs on start).
DATABASE_URL=postgres://postopcare_app:local-dev-only@localhost:5432/postopcare_demo \
PG_ADMIN_URL=postgres://postopcare_master:local-dev-only@localhost:5432/postopcare_demo \
  npm run demo:videos
```

App role access needs no extra step. Roles are cluster-wide in PostgreSQL, so `postopcare_app`
(created by V2, given a login once per cluster by `db/local/app-login.sql`) already exists and
can log in. The per-database grants come from the migrations themselves: `db/flyway.conf` sets
the `${app_db_role}` placeholder to `postopcare_app`, and every migration's GRANT/REVOKE runs
against the new database. Only on a brand-new Postgres cluster do you run
`db/local/app-login.sql` once (as the superuser) after migrating. Check with
`docker exec postopcare-postgres psql -U postopcare_master -d postopcare_demo -c "select rolcanlogin from pg_roles where rolname='postopcare_app'"`
(expect `t`). Do not use `npm run db:*` or docker-compose against a Postgres container that
belongs to another compose project. The database persists after the run; drop it when done.
