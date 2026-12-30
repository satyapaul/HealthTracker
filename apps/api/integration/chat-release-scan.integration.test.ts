/**
 * Virus-scan release path + scan_status guard (open item 2, V16) against a REAL
 * PostgreSQL 16. Runs as `postopcare_app` through the shared RLS helper;
 * fixtures are seeded as the superuser and removed afterwards.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  assertNotPrivileged,
  withRlsTransaction,
  type Pool,
  type RlsContext,
} from '@postopcare/common';
import { makeAdminPool, makeAppPool, rows, VIRTUAL_HOSPITAL_ID } from './db';

const id = {
  adminUser: randomUUID(),
  doc: randomUUID(),
  userA: randomUUID(),
  patientA: randomUUID(),
  thread: randomUUID(),
  row: randomUUID(),
  att: randomUUID(), // pending lab-report attachment
  own: randomUUID(), // released message the patient can attach to
  held: {
    clean: randomUUID(),
    pending: randomUUID(),
    quarantined: randomUUID(),
    mixed: randomUUID(), // one clean + one pending
    none: randomUUID(), // no attachment at all
    released: randomUUID(), // already released
  },
};
const as = {
  patientA: (): RlsContext => ({ userId: id.userA, role: 'patient', patientId: id.patientA }),
  doc: (): RlsContext => ({ userId: id.doc, role: 'doctor', patientId: null }),
  admin: (): RlsContext => ({ userId: id.adminUser, role: 'admin', patientId: null }),
};

let admin: Pool;
let app: Pool;

const release = async (ctx: RlsContext, messageId: string): Promise<boolean> => {
  const res = await withRlsTransaction(app, ctx, (c) =>
    c.query('SELECT chat_release_message($1) AS released', [messageId])
  );
  return (res.rows[0] as { released: boolean }).released;
};
const isReleased = async (messageId: string): Promise<boolean> => {
  const [r] = await rows<{ is_released: boolean }>(
    admin,
    'SELECT is_released FROM chat_messages WHERE id = $1',
    [messageId]
  );
  return r.is_released;
};
const scanOf = async (table: 'attachments' | 'chat_attachments', attId: string) => {
  const [r] = await rows<{ scan_status: string }>(
    admin,
    `SELECT scan_status FROM ${table} WHERE id = $1`,
    [attId]
  );
  return r.scan_status;
};
const addChatAtt = (messageId: string, status: string) =>
  admin.query(
    `INSERT INTO chat_attachments (message_id, object_key, mime_type, scan_status)
     VALUES ($1,$2,'image/png',$3::scan_status)`,
    [messageId, `c/${randomUUID()}`, status]
  );

beforeAll(async () => {
  admin = makeAdminPool();
  app = makeAppPool();
  await assertNotPrivileged(app);
  const users: [string, string][] = [
    [id.adminUser, 'admin'],
    [id.doc, 'doctor'],
    [id.userA, 'patient'],
  ];
  for (const [uid, role] of users) {
    await admin.query(
      `INSERT INTO users (id, role, display_name, email, status) VALUES ($1,$2::user_role,'Test',$3,'active')`,
      [uid, role, `${uid}@release-scan-test.invalid`]
    );
  }
  await admin.query(
    `INSERT INTO patients (id, name, max_id, primary_doctor_id) VALUES ($1,'Patient A',$2,$3)`,
    [id.patientA, `T-${id.patientA}`, id.doc]
  );
  await admin.query(
    `INSERT INTO doctor_patient_assignments (doctor_id, patient_id, assigned_by) VALUES ($1,$2,$3)`,
    [id.doc, id.patientA, id.adminUser]
  );
  await admin.query(
    `INSERT INTO follow_up_rows
       (id, patient_id, pp_date, status, lab_values, engagement_hospital_id, engagement_hospital_name)
     VALUES ($1,$2,'2026-06-01','pending','{"hb":10}',$3,'Virtual')`,
    [id.row, id.patientA, VIRTUAL_HOSPITAL_ID]
  );
  await admin.query(
    `INSERT INTO attachments (id, follow_up_row_id, object_key, original_filename, mime_type, file_size_bytes, uploaded_by)
     VALUES ($1,$2,$3,'a.pdf','application/pdf',10,$4)`,
    [id.att, id.row, `k/${id.att}`, id.userA]
  );
  await admin.query(
    `INSERT INTO chat_threads (id, patient_id, thread_type) VALUES ($1,$2,'patient_care_team')`,
    [id.thread, id.patientA]
  );
  const msgs: [string, boolean][] = [
    [id.own, true],
    [id.held.clean, false],
    [id.held.pending, false],
    [id.held.quarantined, false],
    [id.held.mixed, false],
    [id.held.none, false],
    [id.held.released, true],
  ];
  for (const [mid, rel] of msgs) {
    await admin.query(
      `INSERT INTO chat_messages (id, thread_id, sender_user_id, sender_role, body, is_released)
       VALUES ($1,$2,$3,'patient','m',$4)`,
      [mid, id.thread, id.userA, rel]
    );
  }
  await addChatAtt(id.held.clean, 'clean');
  await addChatAtt(id.held.pending, 'pending');
  await addChatAtt(id.held.quarantined, 'quarantined');
  await addChatAtt(id.held.mixed, 'clean');
  await addChatAtt(id.held.mixed, 'pending');
  await addChatAtt(id.held.released, 'clean');
});

afterAll(async () => {
  await admin.query('DELETE FROM patients WHERE id = $1', [id.patientA]);
  await admin.query('DELETE FROM users WHERE id = ANY($1)', [[id.adminUser, id.doc, id.userA]]);
  await app.end();
  await admin.end();
});

describe('chat_release_message()', () => {
  it('releases a held message whose only attachment is clean', async () => {
    expect(await release(as.patientA(), id.held.clean)).toBe(true);
    expect(await isReleased(id.held.clean)).toBe(true);
  });
  it('does not release a message with a pending attachment', async () => {
    expect(await release(as.patientA(), id.held.pending)).toBe(false);
    expect(await isReleased(id.held.pending)).toBe(false);
  });
  it('does not release a message with a quarantined attachment', async () => {
    expect(await release(as.doc(), id.held.quarantined)).toBe(false);
    expect(await isReleased(id.held.quarantined)).toBe(false);
  });
  it('does not release a message when any attachment is not clean', async () => {
    expect(await release(as.patientA(), id.held.mixed)).toBe(false);
    expect(await isReleased(id.held.mixed)).toBe(false);
  });
  it('does not release a held message that has no attachment', async () => {
    expect(await release(as.patientA(), id.held.none)).toBe(false);
    expect(await isReleased(id.held.none)).toBe(false);
  });
  it('returns false for an already released message and for an unknown id', async () => {
    expect(await release(as.patientA(), id.held.released)).toBe(false);
    expect(await release(as.patientA(), randomUUID())).toBe(false);
  });
  it('touches nothing but is_released', async () => {
    const [r] = await rows<{ body: string; read_by_user_ids: string[]; n: string }>(
      admin,
      `SELECT body, read_by_user_ids,
              (SELECT count(*) FROM chat_attachments WHERE message_id = $1)::text AS n
       FROM chat_messages WHERE id = $1`,
      [id.held.clean]
    );
    expect(r).toMatchObject({ body: 'm', read_by_user_ids: [], n: '1' });
    expect(await scanOf('chat_attachments', (await attIdOf(id.held.clean)) as string)).toBe(
      'clean'
    );
  });
  it('PUBLIC cannot execute it; the app role still cannot UPDATE chat_messages', async () => {
    const [r] = await rows<{ public_exec: boolean }>(
      admin,
      `SELECT has_function_privilege('public', 'chat_release_message(uuid)', 'EXECUTE') AS public_exec`
    );
    expect(r.public_exec).toBe(false);
    await expect(
      withRlsTransaction(app, as.patientA(), (c) =>
        c.query('UPDATE chat_messages SET is_released = TRUE')
      )
    ).rejects.toThrow(/permission denied/i);
  });
});

const attIdOf = async (messageId: string): Promise<string | undefined> =>
  (
    await rows<{ id: string }>(admin, 'SELECT id FROM chat_attachments WHERE message_id = $1', [
      messageId,
    ])
  )[0]?.id;

describe('scan_status cannot be forged by an app-role session', () => {
  it('a patient cannot UPDATE attachments.scan_status (lab report)', async () => {
    await expect(
      withRlsTransaction(app, as.patientA(), (c) =>
        c.query(`UPDATE attachments SET scan_status = 'clean' WHERE id = $1`, [id.att])
      )
    ).rejects.toThrow(/permission denied/i);
    expect(await scanOf('attachments', id.att)).toBe('pending');
  });
  it('a doctor cannot UPDATE attachments.scan_status (lab report)', async () => {
    await expect(
      withRlsTransaction(app, as.doc(), (c) =>
        c.query(`UPDATE attachments SET scan_status = 'clean' WHERE id = $1`, [id.att])
      )
    ).rejects.toThrow(/permission denied/i);
    expect(await scanOf('attachments', id.att)).toBe('pending');
  });
  it('no app-role session can UPDATE chat_attachments', async () => {
    const target = (await attIdOf(id.held.pending)) as string;
    for (const ctx of [as.patientA(), as.doc(), as.admin()]) {
      await expect(
        withRlsTransaction(app, ctx, (c) =>
          c.query(`UPDATE chat_attachments SET scan_status = 'clean' WHERE id = $1`, [target])
        )
      ).rejects.toThrow(/permission denied/i);
    }
    expect(await scanOf('chat_attachments', target)).toBe('pending');
  });
  it('a patient cannot INSERT a lab-report attachment already marked clean', async () => {
    for (const status of ['clean', 'quarantined']) {
      await expect(
        withRlsTransaction(app, as.patientA(), (c) =>
          c.query(
            `INSERT INTO attachments (follow_up_row_id, object_key, original_filename, mime_type, scan_status, uploaded_by)
             VALUES ($1,$2,'x.pdf','application/pdf',$3::scan_status,$4)`,
            [id.row, `k/${randomUUID()}`, status, id.userA]
          )
        )
      ).rejects.toThrow(/row-level security/i);
    }
  });
  it('a patient can still INSERT a lab-report attachment as pending', async () => {
    // V24: uploads need a draft parent row.
    const draftRow = randomUUID();
    await admin.query(
      `INSERT INTO follow_up_rows
         (id, patient_id, pp_date, status, lab_values, engagement_hospital_id, engagement_hospital_name)
       VALUES ($1,$2,'2026-06-02','draft','{}',$3,'Virtual')`,
      [draftRow, id.patientA, VIRTUAL_HOSPITAL_ID]
    );
    const res = await withRlsTransaction(app, as.patientA(), (c) =>
      c.query(
        `INSERT INTO attachments (follow_up_row_id, object_key, original_filename, mime_type, scan_status, uploaded_by)
         VALUES ($1,$2,'x.pdf','application/pdf','pending',$3)`,
        [draftRow, `k/${randomUUID()}`, id.userA]
      )
    );
    expect(res.rowCount).toBe(1);
  });
  it('a patient cannot INSERT a chat attachment already marked clean, and so cannot self-release', async () => {
    await expect(
      withRlsTransaction(app, as.patientA(), (c) =>
        c.query(
          `INSERT INTO chat_attachments (message_id, object_key, mime_type, scan_status)
           VALUES ($1,$2,'image/png','clean')`,
          [id.own, `c/${randomUUID()}`]
        )
      )
    ).rejects.toThrow(/row-level security/i);
  });
  it('a patient can still INSERT a chat attachment as pending', async () => {
    const res = await withRlsTransaction(app, as.patientA(), (c) =>
      c.query(
        `INSERT INTO chat_attachments (message_id, object_key, mime_type)
         VALUES ($1,$2,'image/png')`,
        [id.own, `c/${randomUUID()}`]
      )
    );
    expect(res.rowCount).toBe(1);
  });
  it('not even an admin session can UPDATE attachments.scan_status or modify chat_attachments', async () => {
    await expect(
      withRlsTransaction(app, as.admin(), (c) =>
        c.query(`UPDATE attachments SET scan_status = 'clean' WHERE id = $1`, [id.att])
      )
    ).rejects.toThrow(/permission denied/i);
    await expect(
      withRlsTransaction(app, as.admin(), (c) => c.query('DELETE FROM chat_attachments'))
    ).rejects.toThrow(/permission denied/i);
    expect(await scanOf('attachments', id.att)).toBe('pending');
  });
});
