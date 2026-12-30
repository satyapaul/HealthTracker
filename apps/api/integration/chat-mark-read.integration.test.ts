/**
 * chat_mark_read() authorization (open item 1, V15) against a REAL PostgreSQL 16.
 * Runs as `postopcare_app` through the shared RLS helper; fixtures are seeded as
 * the superuser and removed afterwards.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  assertNotPrivileged,
  withRlsTransaction,
  type Pool,
  type RlsContext,
} from '@postopcare/common';
import { makeAdminPool, makeAppPool, rows } from './db';

const id = {
  adminUser: randomUUID(),
  primaryDoc: randomUUID(), // primary doctor of patient A
  otherDoc: randomUUID(), // primary doctor of nobody
  userA: randomUUID(),
  userB: randomUUID(),
  patientA: randomUUID(),
  patientB: randomUUID(),
  careA: randomUUID(),
  consultA: randomUUID(),
  careB: randomUUID(),
  msgCareA: randomUUID(),
  msgConsultA: randomUUID(),
  msgHeldA: randomUUID(),
  msgCareB: randomUUID(),
};

const as = {
  patientA: (): RlsContext => ({ userId: id.userA, role: 'patient', patientId: id.patientA }),
  patientB: (): RlsContext => ({ userId: id.userB, role: 'patient', patientId: id.patientB }),
  primaryDoc: (): RlsContext => ({ userId: id.primaryDoc, role: 'doctor', patientId: null }),
  otherDoc: (): RlsContext => ({ userId: id.otherDoc, role: 'doctor', patientId: null }),
  admin: (): RlsContext => ({ userId: id.adminUser, role: 'admin', patientId: null }),
};

let admin: Pool;
let app: Pool;

const markRead = (ctx: RlsContext, messageId: string, readerId: string) =>
  withRlsTransaction(app, ctx, (c) =>
    c.query('SELECT chat_mark_read($1, $2)', [messageId, readerId])
  );

const readers = async (messageId: string): Promise<string[]> => {
  const [r] = await rows<{ read_by_user_ids: string[] }>(
    admin,
    'SELECT read_by_user_ids FROM chat_messages WHERE id = $1',
    [messageId]
  );
  return r.read_by_user_ids;
};

beforeAll(async () => {
  admin = makeAdminPool();
  app = makeAppPool();
  await assertNotPrivileged(app);
  const email = (u: string) => `${u}@mark-read-test.invalid`;
  const users: [string, string][] = [
    [id.adminUser, 'admin'],
    [id.primaryDoc, 'doctor'],
    [id.otherDoc, 'doctor'],
    [id.userA, 'patient'],
    [id.userB, 'patient'],
  ];
  for (const [uid, role] of users) {
    await admin.query(
      `INSERT INTO users (id, role, display_name, email, status) VALUES ($1,$2::user_role,'Test',$3,'active')`,
      [uid, role, email(uid)]
    );
  }
  await admin.query(
    `INSERT INTO patients (id, name, max_id, primary_doctor_id) VALUES
       ($1,'Patient A',$3,$5), ($2,'Patient B',$4,NULL)`,
    [id.patientA, id.patientB, `T-${id.patientA}`, `T-${id.patientB}`, id.primaryDoc]
  );
  await admin.query(
    `INSERT INTO chat_threads (id, patient_id, thread_type) VALUES
       ($1,$4,'patient_care_team'), ($2,$4,'doctor_internal_consult'),
       ($3,$5,'patient_care_team')`,
    [id.careA, id.consultA, id.careB, id.patientA, id.patientB]
  );
  await admin.query(
    `INSERT INTO chat_messages (id, thread_id, sender_role, sender_user_id, body, is_released)
     VALUES ($1,$5,'patient',$8,'care A',TRUE),
            ($2,$6,'doctor',$9,'consult A',TRUE),
            ($3,$5,'patient',$8,'held A',FALSE),
            ($4,$7,'patient',$10,'care B',TRUE)`,
    [
      id.msgCareA,
      id.msgConsultA,
      id.msgHeldA,
      id.msgCareB,
      id.careA,
      id.consultA,
      id.careB,
      id.userA,
      id.primaryDoc,
      id.userB,
    ]
  );
});

afterAll(async () => {
  await admin.query('DELETE FROM patients WHERE id = ANY($1)', [[id.patientA, id.patientB]]);
  await admin.query('DELETE FROM users WHERE id = ANY($1)', [
    [id.adminUser, id.primaryDoc, id.otherDoc, id.userA, id.userB],
  ]);
  await app.end();
  await admin.end();
});

describe('chat_mark_read() authorization', () => {
  it("a patient cannot mark another patient's message read", async () => {
    await markRead(as.patientB(), id.msgCareA, id.userB);
    expect(await readers(id.msgCareA)).not.toContain(id.userB);
    await markRead(as.patientA(), id.msgCareB, id.userA);
    expect(await readers(id.msgCareB)).not.toContain(id.userA);
  });

  it('a patient cannot mark a doctor_internal_consult message read', async () => {
    await markRead(as.patientA(), id.msgConsultA, id.userA);
    expect(await readers(id.msgConsultA)).toEqual([]);
  });

  it('a patient cannot mark an unreleased (held-for-scan) message read', async () => {
    await markRead(as.patientA(), id.msgHeldA, id.userA);
    expect(await readers(id.msgHeldA)).toEqual([]);
  });

  it('a caller-supplied reader id that differs from the session user is rejected', async () => {
    await expect(markRead(as.patientA(), id.msgCareA, id.primaryDoc)).rejects.toThrow(
      /reader must be the session user/i
    );
    await expect(markRead(as.patientA(), id.msgCareA, id.userB)).rejects.toThrow(
      /reader must be the session user/i
    );
    expect(await readers(id.msgCareA)).toEqual([]);
  });

  it('a NULL reader id is rejected', async () => {
    await expect(
      withRlsTransaction(app, as.patientA(), (c) =>
        c.query('SELECT chat_mark_read($1, NULL)', [id.msgCareA])
      )
    ).rejects.toThrow(/reader must be the session user/i);
  });

  it('a patient can mark a released message in their own care-team thread', async () => {
    await markRead(as.patientA(), id.msgCareA, id.userA);
    expect(await readers(id.msgCareA)).toEqual([id.userA]);
  });

  it('is idempotent: repeating appends the reader only once', async () => {
    await markRead(as.patientA(), id.msgCareA, id.userA);
    await markRead(as.patientA(), id.msgCareA, id.userA);
    expect(await readers(id.msgCareA)).toEqual([id.userA]);
  });

  it('the primary doctor can mark messages in both threads of their patient', async () => {
    await markRead(as.primaryDoc(), id.msgCareA, id.primaryDoc);
    await markRead(as.primaryDoc(), id.msgConsultA, id.primaryDoc);
    expect(await readers(id.msgCareA)).toContain(id.primaryDoc);
    expect(await readers(id.msgConsultA)).toEqual([id.primaryDoc]);
    await markRead(as.primaryDoc(), id.msgConsultA, id.primaryDoc);
    expect(await readers(id.msgConsultA)).toEqual([id.primaryDoc]);
  });

  it('a doctor who is not the primary doctor cannot mark anything', async () => {
    await markRead(as.otherDoc(), id.msgCareB, id.otherDoc);
    await markRead(as.otherDoc(), id.msgConsultA, id.otherDoc);
    expect(await readers(id.msgCareB)).toEqual([]);
    expect(await readers(id.msgConsultA)).not.toContain(id.otherDoc);
  });

  it('an admin is not a care-team participant and cannot mark', async () => {
    await markRead(as.admin(), id.msgCareB, id.adminUser);
    expect(await readers(id.msgCareB)).toEqual([]);
  });

  it('an unknown message id is a silent no-op', async () => {
    await expect(markRead(as.patientA(), randomUUID(), id.userA)).resolves.toBeDefined();
  });

  it('PUBLIC cannot execute it; the app role still cannot UPDATE the table', async () => {
    const [r] = await rows<{ public_exec: boolean }>(
      admin,
      `SELECT has_function_privilege('public', 'chat_mark_read(uuid, uuid)', 'EXECUTE') AS public_exec`
    );
    expect(r.public_exec).toBe(false);
    await expect(
      withRlsTransaction(app, as.patientA(), (c) =>
        c.query('UPDATE chat_messages SET read_by_user_ids = $1', [[]])
      )
    ).rejects.toThrow(/permission denied/i);
  });
});
