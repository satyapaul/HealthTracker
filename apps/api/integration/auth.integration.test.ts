/**
 * Auth domain end-to-end against REAL PostgreSQL + REAL Redis.
 *
 * Drives the actual auth Lambda handler (`handlerWithDeps`) with the real
 * adapters: pg repository, ioredis, bcrypt. Only the outbound edges that need
 * third-party credentials are substituted — the SMS gateway (captured so the
 * test can read the OTP) and the audit sink (DynamoDB has no local stand-in
 * here) — plus inert OAuth stubs (the OTP path never calls them).
 *
 * This is the "real stores" counterpart to the fake-backed unit tests: it proves
 * OTP sign-in persists to Postgres, the session lands in Redis with a TTL, the
 * session token authenticates /auth/me, and the abuse controls actually bite.
 */
import { randomInt } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Redis } from 'ioredis';
import type { Pool } from '@postopcare/common';
import { handlerWithDeps } from '../functions/auth';
import { buildConfig } from '../functions/auth/factory';
import { makePgDbPort } from '../functions/auth/adapters/pg';
import { createRedisClient, makeIoRedisPort } from '../functions/auth/adapters/redis';
import { bcryptHasher, cryptoIds } from '../functions/auth/adapters/pure';
import { systemClock } from '../functions/auth/ports/clock';
import type { AuthDeps } from '../functions/auth/deps';
import type { AuthAuditEvent } from '../functions/auth/ports/audit';
import { REDIS_URL, makeAdminPool, makeAppPool, rows } from './db';

const phone = `+9190${String(randomInt(0, 100_000_000)).padStart(8, '0')}`;

let appPool: Pool;
let adminPool: Pool;
let redis: Redis;
let handler: ReturnType<typeof handlerWithDeps>;
const sentSms: { to: string; message: string }[] = [];
const auditEvents: AuthAuditEvent[] = [];

async function call(method: string, path: string, body?: unknown, token?: string) {
  const res = await handler({
    httpMethod: method,
    path,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    body: body === undefined ? null : JSON.stringify(body),
  });
  // 204 No Content (e.g. sign-out) has an empty body. The envelope is
  // deliberately untyped here: tests probe many differently-shaped responses.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const json = res.body ? (JSON.parse(res.body) as Record<string, any>) : {};
  return { status: res.statusCode, json };
}

const latestOtp = (): string => {
  const m = /(\d{6})/.exec(sentSms[sentSms.length - 1]?.message ?? '');
  if (!m) throw new Error('no OTP captured');
  return m[1];
};

// State shared across the ordered tests below.
let challengeId = '';
let code = '';
let token = '';
let userId = '';

beforeAll(() => {
  appPool = makeAppPool();
  adminPool = makeAdminPool();
  redis = createRedisClient(REDIS_URL);

  const deps: AuthDeps = {
    db: makePgDbPort(appPool),
    redis: makeIoRedisPort(redis),
    google: { exchangeAndVerify: async () => Promise.reject(new Error('not used')) },
    x: { exchangeAndVerify: async () => Promise.reject(new Error('not used')) },
    sms: {
      send: async (m) => {
        sentSms.push(m);
      },
    },
    audit: {
      write: async (e) => {
        auditEvents.push(e);
      },
    },
    hasher: bcryptHasher,
    clock: systemClock,
    ids: cryptoIds,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    // production defaults (3 sends/hour, 5 attempts, 30d session); the global sign-up
    // cap is raised because its Redis counter outlives a single test run.
    config: buildConfig({ SIGNUP_MAX_PER_HOUR: '1000' }),
  };
  handler = handlerWithDeps(deps);
});

afterAll(async () => {
  await adminPool.query('DELETE FROM otp_challenges WHERE phone_number = $1', [phone]);
  if (userId) await adminPool.query('DELETE FROM users WHERE id = $1', [userId]);
  await redis.del(`otp_rate:${phone}`);
  if (token) await redis.del(`session:${token}`);
  await redis.quit();
  await appPool.end();
  await adminPool.end();
});

describe('OTP sign-in persists to real Postgres and Redis', () => {
  it('POST /auth/otp/send stores a BCRYPT-hashed challenge and texts a code', async () => {
    const r = await call('POST', '/auth/otp/send', { phone_number: phone });
    expect(r.status).toBe(200);
    challengeId = r.json.data.challengeId;
    expect(challengeId).toMatch(/^[0-9a-f-]{36}$/);

    // Neither the code nor the phone may leak into the response.
    const raw = JSON.stringify(r.json);
    expect(raw).not.toContain(phone);
    code = latestOtp();
    expect(raw).not.toContain(code);

    const [row] = await rows<{ otp_hash: string; attempts: number; verified_at: Date | null }>(
      adminPool,
      'SELECT otp_hash, attempts, verified_at FROM otp_challenges WHERE id = $1',
      [challengeId]
    );
    expect(row.otp_hash).toMatch(/^\$2[aby]\$/); // bcrypt, never the plaintext code
    expect(row.otp_hash).not.toContain(code);
    expect(row.attempts).toBe(0);
    expect(row.verified_at).toBeNull();
  });

  it('a wrong code is rejected and the attempt is counted in Postgres', async () => {
    const wrong = code === '000000' ? '111111' : '000000';
    const r = await call('POST', '/auth/otp/verify', { challengeId, otp: wrong });
    expect(r.status).toBe(401);
    expect(r.json.error.code).toBe('INVALID_OTP');

    const [row] = await rows<{ attempts: number }>(
      adminPool,
      'SELECT attempts FROM otp_challenges WHERE id = $1',
      [challengeId]
    );
    expect(row.attempts).toBe(1);
  });

  it('the correct code creates the user, identity and session, and stores the session in Redis with a TTL', async () => {
    const r = await call('POST', '/auth/otp/verify', { challengeId, otp: code });
    expect(r.status).toBe(200);
    token = r.json.data.sessionToken;
    userId = r.json.data.user.id;
    expect(r.json.data.user.role).toBe('patient');

    expect(r.json.data.user.status).toBe('pending_review');
    const [u] = await rows<{
      role: string;
      phone_number: string;
      status: string;
      linked_patient_id: string | null;
    }>(adminPool, 'SELECT role, phone_number, status, linked_patient_id FROM users WHERE id = $1', [
      userId,
    ]);
    // Self sign-up: pending_review, with a placeholder chart already linked.
    expect(u).toMatchObject({ role: 'patient', phone_number: phone, status: 'pending_review' });
    expect(u.linked_patient_id).not.toBeNull();

    const [ident] = await rows<{ provider: string; provider_subject: string }>(
      adminPool,
      'SELECT provider, provider_subject FROM auth_identities WHERE user_id = $1',
      [userId]
    );
    expect(ident).toEqual({ provider: 'sms', provider_subject: phone });

    const [sess] = await rows<{ revoked_at: Date | null }>(
      adminPool,
      'SELECT revoked_at FROM auth_sessions WHERE user_id = $1',
      [userId]
    );
    expect(sess.revoked_at).toBeNull();

    // The authorizer reads exactly this key.
    const cached = JSON.parse((await redis.get(`session:${token}`)) as string);
    // The session carries the placeholder chart created at sign-up.
    expect(cached).toEqual({ userId, role: 'patient', patientId: expect.any(String) });
    const ttl = await redis.ttl(`session:${token}`);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(2_592_000);
  });

  it('GET /auth/me authenticates with the issued token, and rejects missing/forged tokens', async () => {
    const ok = await call('GET', '/auth/me', undefined, token);
    expect(ok.status).toBe(200);
    expect(ok.json.data.id).toBe(userId);

    expect((await call('GET', '/auth/me')).status).toBe(401);
    expect((await call('GET', '/auth/me', undefined, 'not-a-real-token')).status).toBe(401);
  });

  it('an OTP is SINGLE-USE: replaying a verified code must not mint another session', async () => {
    const replay = await call('POST', '/auth/otp/verify', { challengeId, otp: code });
    expect(replay.status).not.toBe(200);
    expect(replay.json.data?.sessionToken).toBeUndefined();
  });

  it('audit records carry no raw phone number', () => {
    const types = auditEvents.map((e) => e.eventType);
    expect(types).toContain('AUTH_OTP_SENT');
    expect(types).toContain('AUTH_LOGIN_OTP');
    expect(JSON.stringify(auditEvents)).not.toContain(phone);
  });
});

describe('abuse controls run on real Redis', () => {
  it('the 4th OTP send within the hour is rate-limited (INCR + EXPIRE on real Redis)', async () => {
    // One send already happened above; two more are allowed (limit is 3/hour).
    expect((await call('POST', '/auth/otp/send', { phone_number: phone })).status).toBe(200);
    expect((await call('POST', '/auth/otp/send', { phone_number: phone })).status).toBe(200);

    const blocked = await call('POST', '/auth/otp/send', { phone_number: phone });
    expect(blocked.status).toBe(429);
    expect(blocked.json.error.code).toBe('RATE_LIMITED');

    // The window must actually expire, or a phone would be blocked forever.
    const ttl = await redis.ttl(`otp_rate:${phone}`);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(3600);
  });

  it('the rate-limit key always has a TTL after a send, and a TTL-less orphan is healed (not blocked forever)', async () => {
    const p = `+9191${String(randomInt(0, 100_000_000)).padStart(8, '0')}`;
    const key = `otp_rate:${p}`;
    try {
      // (a) fresh key: TTL is set by the send itself.
      expect((await call('POST', '/auth/otp/send', { phone_number: p })).status).toBe(200);
      const ttl = await redis.ttl(key);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(3600);
      // (b) simulate the crash between INCR and EXPIRE: counter with NO TTL.
      await redis.del(key);
      await redis.set(key, '1');
      expect(await redis.ttl(key)).toBe(-1);
      expect((await call('POST', '/auth/otp/send', { phone_number: p })).status).toBe(200);
      const healed = await redis.ttl(key);
      expect(healed).toBeGreaterThan(0);
      expect(healed).toBeLessThanOrEqual(3600);
      // (c) the limit still bites: counter is 2 -> 3rd send ok, 4th is 429.
      expect((await call('POST', '/auth/otp/send', { phone_number: p })).status).toBe(200);
      const blocked = await call('POST', '/auth/otp/send', { phone_number: p });
      expect(blocked.status).toBe(429);
      expect(blocked.json.error.code).toBe('RATE_LIMITED');
      expect(await redis.ttl(key)).toBeGreaterThan(0);
    } finally {
      await redis.del(key);
      await adminPool.query('DELETE FROM otp_challenges WHERE phone_number = $1', [p]);
    }
  });
});

describe('brute-force lockout is durable on a real database', () => {
  // REGRESSION: the failed-attempt counter used to be written and then rolled
  // back (the handler threw inside the transaction), so the 5-attempt limit
  // never engaged against real Postgres. Fakes have no transactions and hid it.
  const victim = `+9191${String(randomInt(0, 100_000_000)).padStart(8, '0')}`;

  afterAll(async () => {
    await adminPool.query('DELETE FROM otp_challenges WHERE phone_number = $1', [victim]);
    await redis.del(`otp_rate:${victim}`);
  });

  it('5 wrong guesses lock the challenge; the right code is then useless', async () => {
    const send = await call('POST', '/auth/otp/send', { phone_number: victim });
    expect(send.status).toBe(200);
    const id = send.json.data.challengeId as string;
    const real = latestOtp();
    const wrong = real === '123456' ? '654321' : '123456';

    // Attempts 1–4: rejected, and each one must be PERSISTED.
    for (let i = 1; i <= 4; i++) {
      const r = await call('POST', '/auth/otp/verify', { challengeId: id, otp: wrong });
      expect(r.status).toBe(401);
      const [row] = await rows<{ attempts: number }>(
        adminPool,
        'SELECT attempts FROM otp_challenges WHERE id = $1',
        [id]
      );
      expect(row.attempts).toBe(i);
    }

    // 5th wrong guess hits the cap: 429, and the challenge is destroyed.
    const fifth = await call('POST', '/auth/otp/verify', { challengeId: id, otp: wrong });
    expect(fifth.status).toBe(429);
    expect(fifth.json.error.code).toBe('OTP_MAX_ATTEMPTS');
    const left = await rows(adminPool, 'SELECT 1 FROM otp_challenges WHERE id = $1', [id]);
    expect(left).toHaveLength(0);

    // Even the CORRECT code can no longer be used on that challenge.
    const late = await call('POST', '/auth/otp/verify', { challengeId: id, otp: real });
    expect(late.status).not.toBe(200);
    expect(late.json.data?.sessionToken).toBeUndefined();
  });
});

describe('sign-out', () => {
  it('DELETE /auth/session removes the Redis session so the token stops working', async () => {
    const out = await call('DELETE', '/auth/session', undefined, token);
    expect(out.status).toBe(204);
    expect(await redis.get(`session:${token}`)).toBeNull();
    expect((await call('GET', '/auth/me', undefined, token)).status).toBe(401);
  });
});
