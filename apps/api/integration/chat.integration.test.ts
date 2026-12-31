/**
 * Chat against REAL PostgreSQL via the pg adapter, as `postopcare_app`.
 * Covers: patient and primary doctor exchange messages, an unassigned doctor and
 * another patient are denied, read receipts, system cards (admin only, no
 * direct INSERT), and an immutable transcript (no UPDATE/DELETE path).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { assertNotPrivileged, withRlsTransaction, type Pool } from '@postopcare/common';
import { handlerWithDeps } from '../functions/chat';
import { makePgChatDbPort } from '../functions/chat/adapters/pg';
import type { ChatDeps } from '../functions/chat/deps';
import {
  markRead,
  postSystemCard,
  sendMessage,
  type Principal as ChatPrincipal,
} from '../functions/chat/services/chat-service';
import { AppError } from '../functions/chat/envelope';
import { makeAdminPool, makeAppPool, rows } from './db';
import { callHandler, cleanWorld, principals, seedWorld, type World } from './world';
let admin: Pool;
let app: Pool;
let w: World;
let deps: ChatDeps;
let threadId: string;
const pushes: { userId: string; type: unknown }[] = [];
const as = () => principals(w);
const chatP = (p: { userId: string; role: string; patientId?: string }) => p as ChatPrincipal;
beforeAll(async () => {
  admin = makeAdminPool();
  app = makeAppPool();
  await assertNotPrivileged(app);
  w = await seedWorld(admin, 'chat');
  const connected = new Map<string, string>();
  deps = {
    db: makePgChatDbPort(app),
    connections: {
      connectionFor: async (u) => connected.get(u) ?? null,
      push: async (c, payload) => {
        pushes.push({ userId: c, type: payload.type });
        return true;
      },
    },
    queue: { chatMessageReceived: async () => {} },
    ids: { uuid: () => randomUUID() },
    clock: { now: () => new Date() },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  };
  connected.set(w.doctor1, `conn-${w.doctor1}`);
  const card = await postSystemCard(deps, {
    patientId: w.patientA,
    text: 'Follow-up submitted.',
  });
  threadId = card.threadId;
});
afterAll(async () => {
  await cleanWorld(admin, w);
  await app.end();
  await admin.end();
});
describe('chat pg adapter', () => {
  it('patient and the primary doctor exchange messages; push fans out to the other member', async () => {
    const sent = await sendMessage(deps, chatP(as().patientA()), {
      threadId,
      body: 'hello doctor',
    });
    expect(sent.released).toBe(true);
    expect(pushes.some((p) => p.userId === `conn-${w.doctor1}`)).toBe(true);
    await sendMessage(deps, chatP(as().doctor1()), { threadId, body: 'hello patient' });
    const h = handlerWithDeps(deps);
    const patientView = await callHandler(
      h,
      'GET',
      `/chat/threads/${threadId}/messages`,
      as().patientA()
    );
    expect(patientView.status).toBe(200);
    const bodies = patientView.json.data.messages.map((m: { body: string }) => m.body);
    expect(bodies).toEqual(['Follow-up submitted.', 'hello doctor', 'hello patient']);
    const doctorView = await callHandler(
      h,
      'GET',
      `/chat/threads/${threadId}/messages`,
      as().doctor1()
    );
    expect(doctorView.json.data.messages).toHaveLength(3);
  });
  it('denies another patient and an unrelated doctor; lists no threads for them', async () => {
    const h = handlerWithDeps(deps);
    for (const p of [as().patientB(), as().doctor2()]) {
      const r = await callHandler(h, 'GET', `/chat/threads/${threadId}/messages`, p);
      expect(r.status).toBe(403);
    }
    const list = await callHandler(h, 'GET', `/chat/threads/${w.patientA}`, as().patientB());
    expect(list.json.data.threads).toEqual([]);
    await expect(
      sendMessage(deps, chatP(as().doctor2()), { threadId, body: 'intrusion' })
    ).rejects.toBeInstanceOf(AppError);
    await expect(
      sendMessage(deps, chatP(as().patientB()), { threadId, body: 'intrusion' })
    ).rejects.toBeInstanceOf(AppError);
  });
  it('mark-read appends the reader once', async () => {
    const [m] = await rows<{ id: string }>(
      admin,
      `SELECT id FROM chat_messages WHERE thread_id = $1 AND body = 'hello doctor'`,
      [threadId]
    );
    await markRead(deps, chatP(as().doctor1()), { threadId, messageIds: [m.id] });
    await markRead(deps, chatP(as().doctor1()), { threadId, messageIds: [m.id] });
    const [r] = await rows<{ read_by_user_ids: string[] }>(
      admin,
      'SELECT read_by_user_ids FROM chat_messages WHERE id = $1',
      [m.id]
    );
    expect(r.read_by_user_ids).toEqual([w.doctor1]);
  });
  it('system cards are admin-session only (a doctor session is refused with 42501)', async () => {
    await expect(
      withRlsTransaction(app, { userId: w.doctor1, role: 'doctor', patientId: null }, (c) =>
        c.query('SELECT chat_post_system_card($1, $2, NULL)', [threadId, 'forged'])
      )
    ).rejects.toMatchObject({ code: '42501' });
  });
  it('transcript is immutable: the app role cannot UPDATE or DELETE chat_messages', async () => {
    await expect(
      app.query('UPDATE chat_messages SET body = $1 WHERE thread_id = $2', ['x', threadId])
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      app.query('DELETE FROM chat_messages WHERE thread_id = $1', [threadId])
    ).rejects.toMatchObject({ code: '42501' });
  });
});
describe('POST /chat/threads/{patientId}/care-team (on-demand thread)', () => {
  it('a patient with a primary doctor creates the thread before any review and chats with the doctor', async () => {
    const h = handlerWithDeps(deps);
    const patientId = randomUUID();
    const userId = randomUUID();
    await admin.query(
      `INSERT INTO patients (id, name, max_id, primary_doctor_id) VALUES ($1,'IT Pat N',$2,$3)`,
      [patientId, `${w.run}-N`, w.doctor1]
    );
    await admin.query(
      `INSERT INTO users (id, role, display_name, email, status, linked_patient_id)
       VALUES ($1,'patient','IT PU N',$2,'active',$3)`,
      [userId, `${userId}@chat-it.invalid`, patientId]
    );
    try {
      const principal = { userId, role: 'patient', patientId };
      expect(
        (await callHandler(h, 'GET', `/chat/threads/${patientId}`, principal)).json.data
      ).toEqual({
        threads: [],
      });
      const created = await callHandler(
        h,
        'POST',
        `/chat/threads/${patientId}/care-team`,
        principal
      );
      expect(created.status).toBe(200);
      expect(created.json.data.thread.threadType).toBe('patient_care_team');
      const again = await callHandler(h, 'POST', `/chat/threads/${patientId}/care-team`, principal);
      expect(again.json.data.thread.id).toBe(created.json.data.thread.id);
      const tid = created.json.data.thread.id as string;
      await sendMessage(deps, chatP(principal), { threadId: tid, body: 'before any review' });
      await admin.query(
        `INSERT INTO doctor_patient_assignments (doctor_id, patient_id, assigned_by) VALUES ($1,$2,$3)`,
        [w.doctor1, patientId, w.adminUser]
      );
      const doctorView = await callHandler(
        h,
        'GET',
        `/chat/threads/${tid}/messages`,
        as().doctor1()
      );
      expect(doctorView.json.data.messages.map((m: { body: string }) => m.body)).toEqual([
        'before any review',
      ]);
    } finally {
      await admin.query('DELETE FROM patients WHERE id = $1', [patientId]);
      await admin.query('DELETE FROM users WHERE id = $1', [userId]);
    }
  });
  it('is a 409 for a patient without a primary doctor', async () => {
    const r = await callHandler(
      handlerWithDeps(deps),
      'POST',
      `/chat/threads/${w.patientB}/care-team`,
      as().patientB()
    );
    expect(r.status).toBe(409);
    expect(
      await rows(admin, 'SELECT 1 FROM chat_threads WHERE patient_id = $1', [w.patientB])
    ).toEqual([]);
  });
  it("is a 403 for another patient's id, a doctor and an admin", async () => {
    const h = handlerWithDeps(deps);
    for (const p of [as().patientB(), as().doctor1(), as().admin()]) {
      const r = await callHandler(h, 'POST', `/chat/threads/${w.patientA}/care-team`, p);
      expect(r.status).toBe(403);
    }
  });
});
