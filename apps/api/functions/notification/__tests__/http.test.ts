/**
 * GET /notifications and PATCH /notifications/{id}/read with an in-memory
 * repository that mimics the "own rows only" behaviour.
 */
import { describe, it, expect } from 'vitest';
import { route } from '../router';
import type { NotificationHttpDeps } from '../deps';
import type { NotificationRequest } from '../http';
import type { NotificationRecord, UserNotificationDb, UserNotificationRepository } from '../ports';
interface Stored extends NotificationRecord {
  userId: string;
}
function makeDeps(rows: Stored[]): NotificationHttpDeps {
  const repo: UserNotificationRepository = {
    setSessionContext: async () => {},
    listForUser: async (userId, limit) =>
      rows
        .filter((r) => r.userId === userId)
        .slice(0, limit)
        .map(({ userId: _u, ...rest }) => rest),
    markRead: async (userId, id, at) => {
      const r = rows.find((x) => x.id === id && x.userId === userId);
      if (!r) return null;
      r.readAt = r.readAt ?? at;
      const { userId: _u, ...rest } = r;
      return rest;
    },
  };
  const db: UserNotificationDb = { transaction: (fn) => fn(repo) };
  return {
    db,
    clock: { now: () => new Date('2026-01-01T00:00:00.000Z') },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  };
}
function req(partial: Partial<NotificationRequest> & Pick<NotificationRequest, 'method' | 'path'>) {
  return {
    headers: {},
    body: null,
    principal: null,
    pathParams: {},
    query: {},
    ...partial,
  } as NotificationRequest;
}
const seed = (): Stored[] => [
  {
    id: 'n1',
    userId: 'u1',
    eventType: 'DOCTOR_RESPONDED',
    payload: { deepLink: 'https://x/y' },
    readAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'n2',
    userId: 'u2',
    eventType: 'FOLLOWUP_SUBMITTED',
    payload: {},
    readAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
  },
];
const u1 = { userId: 'u1', role: 'doctor' as const, patientId: '' };
describe('notification http', () => {
  it('401 without a principal', async () => {
    const res = await route(makeDeps(seed()), req({ method: 'GET', path: '/notifications' }));
    expect(res.statusCode).toBe(401);
  });
  it('lists only the caller own notifications with an unread count', async () => {
    const res = await route(
      makeDeps(seed()),
      req({ method: 'GET', path: '/notifications', principal: u1 })
    );
    const body = JSON.parse(res.body);
    expect(res.statusCode).toBe(200);
    expect(body.data.notifications.map((n: { id: string }) => n.id)).toEqual(['n1']);
    expect(body.data.unreadCount).toBe(1);
  });
  it('marks own notification read; another user notification is 404', async () => {
    const deps = makeDeps(seed());
    const own = await route(
      deps,
      req({ method: 'PATCH', path: '/notifications/n1/read', principal: u1 })
    );
    expect(own.statusCode).toBe(200);
    expect(JSON.parse(own.body).data.notification.readAt).toBe('2026-01-01T00:00:00.000Z');
    const other = await route(
      deps,
      req({ method: 'PATCH', path: '/notifications/n2/read', principal: u1 })
    );
    expect(other.statusCode).toBe(404);
  });
  it('rejects a bad limit with 400 and a patient without a linked chart with 403', async () => {
    const bad = await route(
      makeDeps(seed()),
      req({ method: 'GET', path: '/notifications', principal: u1, query: { limit: '0' } })
    );
    expect(bad.statusCode).toBe(400);
    const unlinked = await route(
      makeDeps(seed()),
      req({
        method: 'GET',
        path: '/notifications',
        principal: { userId: 'u1', role: 'patient', patientId: '' },
      })
    );
    expect(unlinked.statusCode).toBe(403);
  });
});
