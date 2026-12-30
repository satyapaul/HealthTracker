/**
 * Fail-closed proof for the auth-only "unlinked patient" RLS opt-in.
 *
 * A brand-new SMS/OAuth user is a `patient` with no linked chart. The context
 * the opt-in produces (patientId null -> '') must see ZERO rows in every
 * patient-scoped table and must not be able to insert into them. Fixtures are
 * seeded as the superuser; all assertions run as `postopcare_app`.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  assertNotPrivileged,
  normalizeAuthContextAllowingUnlinkedPatient,
  normalizeAuthorizerContext,
  withRlsTransaction,
  type Pool,
  type RlsContext,
} from '@postopcare/common';
import { VIRTUAL_HOSPITAL_ID, makeAdminPool, makeAppPool, rows } from './db';

const id = {
  newUser: randomUUID(),
  otherUser: randomUUID(),
  patient: randomUUID(),
  row: randomUUID(),
  thread: randomUUID(),
  msg: randomUUID(),
  att: randomUUID(),
  chatAtt: randomUUID(),
};

let admin: Pool;
let app: Pool;
let ctx: RlsContext;

beforeAll(async () => {
  admin = makeAdminPool();
  app = makeAppPool();
  await assertNotPrivileged(app);
  ctx = normalizeAuthContextAllowingUnlinkedPatient({
    userId: id.newUser,
    role: 'patient',
    patientId: null,
  });
  await admin.query(
    `INSERT INTO users (id, role, display_name, email, status) VALUES
       ($1,'patient','Unlinked User',$3,'active'), ($2,'patient','Other User',$4,'active')`,
    [id.newUser, id.otherUser, `${id.newUser}@unlinked.invalid`, `${id.otherUser}@unlinked.invalid`]
  );
  await admin.query(`INSERT INTO patients (id, name, max_id) VALUES ($1,'Some Patient',$2)`, [
    id.patient,
    `T-${id.patient}`,
  ]);
  await admin.query(
    `INSERT INTO follow_up_rows
       (id, patient_id, pp_date, status, lab_values, engagement_hospital_id, engagement_hospital_name)
     VALUES ($1,$2,'2026-06-01','pending','{"hb":10}',$3,'Virtual')`,
    [id.row, id.patient, VIRTUAL_HOSPITAL_ID]
  );
  await admin.query(
    `INSERT INTO attachments (id, follow_up_row_id, object_key, original_filename, mime_type, file_size_bytes)
     VALUES ($1,$2,$3,'a.pdf','application/pdf',10)`,
    [id.att, id.row, `k/${id.att}`]
  );
  await admin.query(
    `INSERT INTO chat_threads (id, patient_id, thread_type) VALUES ($1,$2,'patient_care_team')`,
    [id.thread, id.patient]
  );
  await admin.query(
    `INSERT INTO chat_messages (id, thread_id, sender_user_id, sender_role, body, is_released)
     VALUES ($1,$2,$3,'patient','hello',TRUE)`,
    [id.msg, id.thread, id.otherUser]
  );
  await admin.query(
    `INSERT INTO chat_attachments (id, message_id, object_key, mime_type) VALUES ($1,$2,$3,'image/png')`,
    [id.chatAtt, id.msg, `c/${id.chatAtt}`]
  );
});

afterAll(async () => {
  if (admin) {
    await admin.query('DELETE FROM chat_threads WHERE id = $1', [id.thread]);
    await admin.query('DELETE FROM follow_up_rows WHERE id = $1', [id.row]);
    await admin.query('DELETE FROM patients WHERE id = $1', [id.patient]);
    await admin.query('DELETE FROM users WHERE id = ANY($1)', [[id.newUser, id.otherUser]]);
    await admin.end();
  }
  if (app) await app.end();
});

const TABLES = [
  'patients',
  'follow_up_rows',
  'attachments',
  'chat_threads',
  'chat_messages',
  'chat_attachments',
  'doctor_patient_assignments',
  'dose_changes',
  'doctor_responses',
  'milestones',
  'reminder_schedules',
  'notifications',
];

describe('unlinked patient context (auth opt-in) is fail-closed', () => {
  it('the default normalizer still rejects the same principal', () => {
    expect(() =>
      normalizeAuthorizerContext({ userId: id.newUser, role: 'patient', patientId: null })
    ).toThrow();
  });

  it('the opt-in yields a null patient scope', () => {
    expect(ctx).toEqual({ userId: id.newUser, role: 'patient', patientId: null });
  });

  it.each(TABLES)('sees zero rows in %s (no error)', async (table) => {
    const n = await withRlsTransaction(app, ctx, async (c) => {
      const r = await c.query(`SELECT count(*)::int AS n FROM ${table}`);
      return r.rows[0].n as number;
    });
    expect(n).toBe(0);
  });

  it('cannot read the seeded rows by id', async () => {
    const got = await withRlsTransaction(app, ctx, async (c) => ({
      patient: (await c.query('SELECT 1 FROM patients WHERE id = $1', [id.patient])).rowCount,
      row: (await c.query('SELECT 1 FROM follow_up_rows WHERE id = $1', [id.row])).rowCount,
      thread: (await c.query('SELECT 1 FROM chat_threads WHERE id = $1', [id.thread])).rowCount,
      att: (await c.query('SELECT 1 FROM attachments WHERE id = $1', [id.att])).rowCount,
    }));
    expect(got).toEqual({ patient: 0, row: 0, thread: 0, att: 0 });
  });

  it('cannot insert a patient, follow-up row, thread or message', async () => {
    const attempts: Array<[string, string, unknown[]]> = [
      [
        'patients',
        `INSERT INTO patients (id, name, max_id) VALUES ($1,'X',$2)`,
        [randomUUID(), `T-${randomUUID()}`],
      ],
      [
        'follow_up_rows',
        `INSERT INTO follow_up_rows (id, patient_id, pp_date, status, lab_values, engagement_hospital_id, engagement_hospital_name)
         VALUES ($1,$2,'2026-07-01','pending','{}',$3,'Virtual')`,
        [randomUUID(), id.patient, VIRTUAL_HOSPITAL_ID],
      ],
      [
        'chat_threads',
        `INSERT INTO chat_threads (id, patient_id, thread_type) VALUES ($1,$2,'patient_care_team')`,
        [randomUUID(), id.patient],
      ],
      [
        'chat_messages',
        `INSERT INTO chat_messages (id, thread_id, sender_user_id, sender_role, body)
         VALUES ($1,$2,$3,'patient','x')`,
        [randomUUID(), id.thread, id.newUser],
      ],
      [
        'attachments',
        `INSERT INTO attachments (id, follow_up_row_id, object_key, original_filename, mime_type, file_size_bytes)
         VALUES ($1,$2,$3,'a.pdf','application/pdf',1)`,
        [randomUUID(), id.row, `k/${randomUUID()}`],
      ],
      [
        'chat_attachments',
        `INSERT INTO chat_attachments (id, message_id, object_key, mime_type) VALUES ($1,$2,$3,'image/png')`,
        [randomUUID(), id.msg, `c/${randomUUID()}`],
      ],
    ];
    for (const [table, sql, params] of attempts) {
      await expect(
        withRlsTransaction(app, ctx, (c) => c.query(sql, params)),
        table
      ).rejects.toThrow();
    }
    expect(
      await rows(admin, 'SELECT count(*)::int AS n FROM follow_up_rows WHERE patient_id = $1', [
        id.patient,
      ])
    ).toEqual([{ n: 1 }]);
  });

  it('cannot modify existing rows (updates/deletes affect nothing)', async () => {
    const res = await withRlsTransaction(app, ctx, async (c) => ({
      upd: (await c.query(`UPDATE patients SET name = 'hacked' WHERE id = $1`, [id.patient]))
        .rowCount,
      del: (await c.query('DELETE FROM follow_up_rows WHERE id = $1', [id.row])).rowCount,
    }));
    expect(res).toEqual({ upd: 0, del: 0 });
    const [p] = await rows<{ name: string }>(admin, 'SELECT name FROM patients WHERE id = $1', [
      id.patient,
    ]);
    expect(p.name).toBe('Some Patient');
  });
});
