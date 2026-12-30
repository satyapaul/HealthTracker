/**
 * Admin onboarding against REAL PostgreSQL + Redis: admin creates a doctor and a
 * patient login and assigns the doctor; both can then sign in by OTP (fixed
 * local code, no SMS). Non-admins get 403. Auth events land in
 * audit_auth_events without PHI.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomInt, randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { assertNotPrivileged, type Pool } from '@postopcare/common';
import { handlerWithDeps as adminHandler } from '../functions/admin';
import { makePgAdminDbPort } from '../functions/admin/adapters/pg';
import { handlerWithDeps as authHandler } from '../functions/auth';
import { buildConfig, LOCAL_DEV_OTP_CODE } from '../functions/auth/factory';
import { makePgDbPort } from '../functions/auth/adapters/pg';
import { makePgAuditWriter } from '../functions/auth/adapters/pg-audit';
import { createRedisClient, makeIoRedisPort } from '../functions/auth/adapters/redis';
import { bcryptHasher, cryptoIds } from '../functions/auth/adapters/pure';
import { systemClock } from '../functions/auth/ports/clock';
import { REDIS_URL, makeAdminPool, makeAppPool, rows } from './db';
import { callHandler, cleanWorld, principals, seedWorld, type World } from './world';
let admin: Pool;
let app: Pool;
let redis: Redis;
let w: World;
let adminApi: ReturnType<typeof adminHandler>;
let authApi: ReturnType<typeof authHandler>;
const logger = { info: () => {}, warn: () => {}, error: () => {} };
const as = () => principals(w);
const phone = () => `+9188${String(randomInt(0, 100_000_000)).padStart(8, '0')}`;
const doctorPhone = phone();
const patientPhone = phone();
const tokens: string[] = [];
const createdUsers: string[] = [];
async function login(p: string) {
  const send = await authApi({
    httpMethod: 'POST',
    path: '/auth/otp/send',
    headers: {},
    body: JSON.stringify({ phone_number: p }),
  });
  const challengeId = JSON.parse(send.body).data.challengeId as string;
  const verify = await authApi({
    httpMethod: 'POST',
    path: '/auth/otp/verify',
    headers: {},
    body: JSON.stringify({ challengeId, otp: LOCAL_DEV_OTP_CODE }),
  });
  expect(verify.statusCode).toBe(200);
  const data = JSON.parse(verify.body).data;
  tokens.push(data.sessionToken);
  return data as { sessionToken: string; user: { id: string; role: string } };
}
beforeAll(async () => {
  admin = makeAdminPool();
  app = makeAppPool(6);
  redis = createRedisClient(REDIS_URL);
  await assertNotPrivileged(app);
  w = await seedWorld(admin, 'adm');
  adminApi = adminHandler({
    db: makePgAdminDbPort(app),
    clock: { now: () => new Date() },
    ids: { uuid: () => randomUUID() },
    logger,
    config: { defaultPageSize: 25, maxPageSize: 100 },
  });
  authApi = authHandler({
    db: makePgDbPort(app),
    redis: makeIoRedisPort(redis),
    google: { exchangeAndVerify: async () => Promise.reject(new Error('not used')) },
    x: { exchangeAndVerify: async () => Promise.reject(new Error('not used')) },
    sms: { send: async () => {} },
    audit: makePgAuditWriter(app),
    hasher: bcryptHasher,
    clock: systemClock,
    ids: { ...cryptoIds, otpCode: () => LOCAL_DEV_OTP_CODE },
    logger,
    config: buildConfig({}),
  });
});
afterAll(async () => {
  await admin.query('DELETE FROM otp_challenges WHERE phone_number = ANY($1)', [
    [doctorPhone, patientPhone],
  ]);
  await admin.query('DELETE FROM audit_auth_events WHERE user_id = ANY($1)', [createdUsers]);
  await admin.query('DELETE FROM doctor_patient_assignments WHERE patient_id = $1', [w.patientB]);
  await admin.query('DELETE FROM users WHERE phone_number = ANY($1)', [
    [doctorPhone, patientPhone],
  ]);
  for (const t of tokens) await redis.del(`session:${t}`);
  for (const p of [doctorPhone, patientPhone]) await redis.del(`otp_rate:${p}`);
  await cleanWorld(admin, w);
  await redis.quit();
  await app.end();
  await admin.end();
});
describe('admin onboarding endpoints', () => {
  it('non-admins get 403 on every onboarding route', async () => {
    const cases: [string, string, unknown][] = [
      ['GET', '/admin/doctors', undefined],
      ['POST', '/admin/doctors', { displayName: 'x', phoneNumber: doctorPhone }],
      ['POST', `/admin/patients/${w.patientB}/user`, { phoneNumber: patientPhone }],
      ['POST', `/admin/patients/${w.patientB}/assignments`, { doctorId: w.doctor2 }],
    ];
    for (const p of [as().doctor1(), as().patientA()]) {
      for (const [m, path, body] of cases) {
        const r = await callHandler(adminApi, m, path, p, body);
        expect(r.status).toBe(403);
      }
    }
  });
  it('onboards a doctor and a patient login, assigns the doctor, and both can sign in by OTP', async () => {
    const created = await callHandler(adminApi, 'POST', '/admin/doctors', as().admin(), {
      displayName: 'IT Onboarded Doctor',
      phoneNumber: doctorPhone,
    });
    expect(created.status).toBe(201);
    const doctorId = created.json.data.doctor.id as string;
    createdUsers.push(doctorId);
    const list = await callHandler(adminApi, 'GET', '/admin/doctors', as().admin());
    expect(list.json.data.doctors.map((d: { id: string }) => d.id)).toContain(doctorId);
    const link = await callHandler(
      adminApi,
      'POST',
      `/admin/patients/${w.patientB}/user`,
      as().admin(),
      {
        phoneNumber: patientPhone,
      }
    );
    expect(link.status).toBe(201);
    createdUsers.push(link.json.data.user.id);
    const dup = await callHandler(
      adminApi,
      'POST',
      `/admin/patients/${w.patientB}/user`,
      as().admin(),
      {
        phoneNumber: patientPhone,
      }
    );
    expect(dup.status).toBe(409);
    const assign = await callHandler(
      adminApi,
      'POST',
      `/admin/patients/${w.patientB}/assignments`,
      as().admin(),
      { doctorId }
    );
    expect(assign.status).toBe(201);
    const again = await callHandler(
      adminApi,
      'POST',
      `/admin/patients/${w.patientB}/assignments`,
      as().admin(),
      { doctorId }
    );
    expect(again.status).toBe(409);
    const d = await login(doctorPhone);
    expect(d.user).toMatchObject({ id: doctorId, role: 'doctor' });
    const p = await login(patientPhone);
    expect(p.user.role).toBe('patient');
    const session = JSON.parse((await redis.get(`session:${p.sessionToken}`)) ?? '{}');
    expect(session.patientId).toBe(w.patientB);
  });
  it('unknown chart is 404 and a non-doctor assignee is 400', async () => {
    const missing = await callHandler(
      adminApi,
      'POST',
      `/admin/patients/${randomUUID()}/user`,
      as().admin(),
      {
        phoneNumber: phone(),
      }
    );
    expect(missing.status).toBe(404);
    const notDoctor = await callHandler(
      adminApi,
      'POST',
      `/admin/patients/${w.patientB}/assignments`,
      as().admin(),
      { doctorId: w.patientUserA }
    );
    expect(notDoctor.status).toBe(400);
  });
  it('affiliation endpoint now sees real doctors (admin_get_user_role)', async () => {
    const h = await callHandler(adminApi, 'POST', '/admin/hospitals', as().admin(), {
      hospitalCode: `IT${randomInt(0, 1e6)}`,
      hospitalName: 'IT Hospital',
      hospitalType: 'general',
      addressLine1: 'x',
      city: 'y',
      country: 'IN',
    });
    expect(h.status).toBe(201);
    const hospitalId = h.json.data.hospitalId ?? h.json.data.id;
    const aff = await callHandler(
      adminApi,
      'POST',
      `/admin/hospitals/${hospitalId}/affiliations`,
      as().admin(),
      {
        doctorId: w.doctor2,
        isPrimary: true,
      }
    );
    expect(aff.status).toBe(201);
    await admin.query('DELETE FROM hospital_doctor_affiliations WHERE hospital_id = $1', [
      hospitalId,
    ]);
    await admin.query('DELETE FROM hospitals WHERE id = $1', [hospitalId]);
  });
});
describe('auth audit writer', () => {
  it('records OTP events in audit_auth_events with a hashed subject and no phone or code', async () => {
    const events = await rows<{ event_type: string; subject_ref: string | null; detail: unknown }>(
      admin,
      `SELECT event_type, subject_ref, detail FROM audit_auth_events
        WHERE event_type IN ('AUTH_OTP_SENT','AUTH_LOGIN_OTP') AND occurred_at > now() - interval '5 minutes'
          AND (user_id = ANY($1) OR subject_ref IS NOT NULL)`,
      [createdUsers]
    );
    expect(events.some((e) => e.event_type === 'AUTH_OTP_SENT')).toBe(true);
    const raw = JSON.stringify(events);
    expect(raw).not.toContain(doctorPhone);
    expect(raw).not.toContain(patientPhone);
    expect(raw).not.toContain(LOCAL_DEV_OTP_CODE);
  });
});
