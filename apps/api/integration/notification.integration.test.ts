/**
 * Notification dispatcher + HTTP reads against REAL PostgreSQL, as
 * `postopcare_app`. Dispatching an event writes in-app rows for the right care
 * team members only; a user can only read and mark their own rows.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { assertNotPrivileged, withRlsTransaction, type Pool } from '@postopcare/common';
import { dispatchEvent } from '../functions/notification/dispatcher';
import { httpHandlerWithDeps } from '../functions/notification';
import {
  makePgNotificationDbTransactor,
  makePgUserNotificationDb,
} from '../functions/notification/adapters/pg';
import type { DispatcherDeps } from '../functions/notification/deps';
import { makeAdminPool, makeAppPool, rows } from './db';
import { callHandler, cleanWorld, principals, seedWorld, type World } from './world';
let admin: Pool;
let app: Pool;
let w: World;
let dispatcherDeps: DispatcherDeps;
let http: ReturnType<typeof httpHandlerWithDeps>;
const logger = { info: () => {}, warn: () => {}, error: () => {} };
const as = () => principals(w);
const idsFor = (userId: string) =>
  rows<{ id: string; event_type: string; payload: Record<string, unknown> }>(
    admin,
    'SELECT id, event_type, payload FROM notifications WHERE user_id = $1 ORDER BY created_at, id',
    [userId]
  );
beforeAll(async () => {
  admin = makeAdminPool();
  app = makeAppPool();
  await assertNotPrivileged(app);
  w = await seedWorld(admin, 'notif');
  dispatcherDeps = {
    db: makePgNotificationDbTransactor(app),
    queue: { enqueue: async () => {} },
    ids: { uuid: () => randomUUID() },
    clock: { now: () => new Date() },
    logger,
    config: { appBaseUrl: 'https://app.example.invalid', appName: 'App' },
  };
  http = httpHandlerWithDeps({
    db: makePgUserNotificationDb(app),
    clock: { now: () => new Date() },
    logger,
  });
});
afterAll(async () => {
  await cleanWorld(admin, w);
  await app.end();
  await admin.end();
});
describe('notification pg adapter', () => {
  it('doctor-facing events reach the primary/assigned doctor only; patient events reach the patient user only', async () => {
    const rowId = randomUUID();
    const a = await dispatchEvent(dispatcherDeps, {
      eventId: randomUUID(),
      eventType: 'FOLLOWUP_SUBMITTED',
      patientId: w.patientA,
      payload: { rowId },
    });
    expect(a.notificationsCreated).toBe(1);
    const b = await dispatchEvent(dispatcherDeps, {
      eventId: randomUUID(),
      eventType: 'DOCTOR_RESPONDED',
      patientId: w.patientA,
      payload: { rowId },
    });
    expect(b.notificationsCreated).toBe(1);
    expect((await idsFor(w.doctor1)).map((n) => n.event_type)).toEqual(['FOLLOWUP_SUBMITTED']);
    expect((await idsFor(w.patientUserA)).map((n) => n.event_type)).toEqual(['DOCTOR_RESPONDED']);
    expect(await idsFor(w.doctor2)).toEqual([]);
    expect(await idsFor(w.patientUserB)).toEqual([]);
  });
  it('payloads carry ids and a deep link only', async () => {
    const [n] = await idsFor(w.patientUserA);
    expect(Object.keys(n.payload).sort()).toEqual(['deepLink', 'eventId', 'patientId', 'rowId']);
    expect(String(n.payload.deepLink)).toMatch(/^https:\/\//);
  });
  it('users read and mark only their own notifications', async () => {
    const mine = await callHandler(http, 'GET', '/notifications', as().patientA());
    expect(mine.status).toBe(200);
    expect(mine.json.data.notifications).toHaveLength(1);
    expect(mine.json.data.unreadCount).toBe(1);
    const theirs = await callHandler(http, 'GET', '/notifications', as().patientB());
    expect(theirs.json.data.notifications).toEqual([]);
    const id = mine.json.data.notifications[0].id as string;
    const cross = await callHandler(http, 'PATCH', `/notifications/${id}/read`, as().patientB());
    expect(cross.status).toBe(404);
    const crossDoctor = await callHandler(
      http,
      'PATCH',
      `/notifications/${id}/read`,
      as().doctor1()
    );
    expect(crossDoctor.status).toBe(404);
    const ok = await callHandler(http, 'PATCH', `/notifications/${id}/read`, as().patientA());
    expect(ok.status).toBe(200);
    expect(ok.json.data.notification.readAt).not.toBeNull();
    const [row] = await rows<{ read_at: Date | null }>(
      admin,
      'SELECT read_at FROM notifications WHERE id = $1',
      [id]
    );
    expect(row.read_at).not.toBeNull();
  });
  it('care_team_user_ids refuses callers outside the care team (42501)', async () => {
    await expect(
      withRlsTransaction(
        app,
        { userId: w.patientUserB, role: 'patient', patientId: w.patientB },
        (c) => c.query('SELECT * FROM care_team_user_ids($1)', [w.patientA])
      )
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      withRlsTransaction(app, { userId: w.doctor2, role: 'doctor', patientId: null }, (c) =>
        c.query('SELECT * FROM care_team_user_ids($1)', [w.patientA])
      )
    ).rejects.toMatchObject({ code: '42501' });
  });
});
