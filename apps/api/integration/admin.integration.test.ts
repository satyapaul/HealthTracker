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
import { handlerWithDeps as onboardingHandler } from '../functions/onboarding';
import { makePgOnboardingDbPort } from '../functions/onboarding/adapters/pg';
import { DEFAULT_CONFIG as ONBOARDING_CONFIG } from '../functions/onboarding/factory';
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
let onboardingApi: ReturnType<typeof onboardingHandler>;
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
    // The global sign-up cap lives in a shared Redis counter; raise it for the run.
    config: buildConfig({ SIGNUP_MAX_PER_HOUR: '1000' }),
  });
  onboardingApi = onboardingHandler({
    db: makePgOnboardingDbPort(app),
    counter: makeIoRedisPort(redis),
    logger,
    config: { ...ONBOARDING_CONFIG },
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
describe('self-onboarding review queue', () => {
  const patientPhoneA = phone();
  const patientPhoneB = phone();
  const doctorPhoneNew = phone();
  const phones = [patientPhoneA, patientPhoneB, doctorPhoneNew];
  const signedUp: string[] = [];
  let hospitalId = '';

  async function signUp(p: string, signupRole?: string) {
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
      body: JSON.stringify({ challengeId, otp: LOCAL_DEV_OTP_CODE, signupRole }),
    });
    expect(verify.statusCode).toBe(200);
    const data = JSON.parse(verify.body).data;
    tokens.push(data.sessionToken);
    signedUp.push(data.user.id);
    createdUsers.push(data.user.id);
    return data as { user: { id: string; role: string; status: string } };
  }

  beforeAll(async () => {
    const h = await callHandler(adminApi, 'POST', '/admin/hospitals', as().admin(), {
      hospitalCode: `RQ${randomInt(0, 1e6)}`,
      hospitalName: 'IT Review Hospital',
      hospitalType: 'general',
      addressLine1: 'x',
      city: 'y',
      country: 'IN',
    });
    hospitalId = (h.json.data.hospitalId ?? h.json.data.id) as string;
  });

  afterAll(async () => {
    const { rows: linked } = await admin.query<{ linked_patient_id: string | null }>(
      'SELECT linked_patient_id FROM users WHERE id = ANY($1)',
      [signedUp]
    );
    await admin.query('DELETE FROM hospital_doctor_affiliations WHERE doctor_id = ANY($1)', [
      signedUp,
    ]);
    await admin.query('DELETE FROM audit_auth_events WHERE user_id = ANY($1)', [signedUp]);
    await admin.query('DELETE FROM otp_challenges WHERE phone_number = ANY($1)', [phones]);
    await admin.query('DELETE FROM users WHERE id = ANY($1)', [signedUp]);
    await admin.query('DELETE FROM patients WHERE id = ANY($1)', [
      linked.map((r) => r.linked_patient_id).filter((id) => id !== null),
    ]);
    await admin.query('DELETE FROM hospitals WHERE id = $1', [hospitalId]);
    for (const p of phones) await redis.del(`otp_rate:${p}`);
  });

  it('lists self-signed-up patients and doctors, approves them, and records the history', async () => {
    const patientSignup = await signUp(patientPhoneA);
    const doctorSignup = await signUp(doctorPhoneNew, 'doctor');
    expect(patientSignup.user).toMatchObject({ role: 'patient', status: 'pending_review' });
    expect(doctorSignup.user).toMatchObject({ role: 'doctor', status: 'pending_review' });
    const patientId = patientSignup.user.id;
    const doctorId = doctorSignup.user.id;

    // A doctor cannot be approved before submitting a profile.
    const early = await callHandler(
      adminApi,
      'POST',
      `/admin/onboarding/${doctorId}/approve`,
      as().admin()
    );
    expect(early.status).toBe(409);

    const profile = await callHandler(
      onboardingApi,
      'PUT',
      '/onboarding/doctor-profile',
      { userId: doctorId, role: 'doctor' },
      { displayName: 'IT Review Doctor', hospitalId, roleAtHospital: 'Surgeon' }
    );
    expect(profile.status).toBe(200);

    const queue = await callHandler(adminApi, 'GET', '/admin/onboarding/queue', as().admin());
    expect(queue.status).toBe(200);
    const items = queue.json.data.items as {
      userId: string;
      role: string;
      patient: { maxId: string } | null;
      doctor: { hospitalId: string } | null;
    }[];
    const p = items.find((i) => i.userId === patientId);
    const d = items.find((i) => i.userId === doctorId);
    expect(p?.patient?.maxId).toMatch(/^PENDING-/);
    expect(d?.doctor?.hospitalId).toBe(hospitalId);

    for (const principal of [as().doctor1(), as().patientA()]) {
      expect(
        (await callHandler(adminApi, 'GET', '/admin/onboarding/queue', principal)).status
      ).toBe(403);
      expect(
        (await callHandler(adminApi, 'POST', `/admin/onboarding/${patientId}/approve`, principal))
          .status
      ).toBe(403);
    }

    for (const id of [patientId, doctorId]) {
      const ok = await callHandler(
        adminApi,
        'POST',
        `/admin/onboarding/${id}/approve`,
        as().admin()
      );
      expect(ok.status).toBe(200);
      expect(ok.json.data.status).toBe('active');
    }
    const again = await callHandler(
      adminApi,
      'POST',
      `/admin/onboarding/${patientId}/approve`,
      as().admin()
    );
    expect(again.status).toBe(409);

    const { rows: aff } = await admin.query<{ status: string }>(
      'SELECT status FROM hospital_doctor_affiliations WHERE doctor_id = $1',
      [doctorId]
    );
    expect(aff.map((r) => r.status)).toEqual(['active']);
    const { rows: hist } = await admin.query<{ to_status: string; reason: string }>(
      'SELECT to_status, reason FROM user_status_history WHERE user_id = $1 ORDER BY created_at, id',
      [patientId]
    );
    expect(hist.map((r) => r.to_status)).toEqual(['pending_review', 'active']);
  });

  it('rejects with a required reason that is stored in the history, then lists it as rejected', async () => {
    const { user } = await signUp(patientPhoneB);
    const blank = await callHandler(
      adminApi,
      'POST',
      `/admin/onboarding/${user.id}/reject`,
      as().admin(),
      { reason: '   ' }
    );
    expect(blank.status).toBe(400);
    expect(blank.json.error.code).toBe('VALIDATION_ERROR');
    const missing = await callHandler(
      adminApi,
      'POST',
      `/admin/onboarding/${user.id}/reject`,
      as().admin(),
      {}
    );
    expect(missing.status).toBe(400);

    const rej = await callHandler(
      adminApi,
      'POST',
      `/admin/onboarding/${user.id}/reject`,
      as().admin(),
      { reason: ' MAX ID could not be verified ' }
    );
    expect(rej.status).toBe(200);
    expect(rej.json.data.status).toBe('rejected');
    const { rows } = await admin.query<{
      to_status: string;
      reason: string;
      actor_user_id: string;
    }>(
      `SELECT to_status, reason, actor_user_id FROM user_status_history
        WHERE user_id = $1 AND to_status = 'rejected'`,
      [user.id]
    );
    expect(rows).toEqual([
      {
        to_status: 'rejected',
        reason: 'MAX ID could not be verified',
        actor_user_id: w.adminUser,
      },
    ]);

    const list = await callHandler(
      adminApi,
      'GET',
      '/admin/onboarding/queue',
      as().admin(),
      undefined,
      {
        status: 'rejected',
      }
    );
    expect(list.json.data.items.map((i: { userId: string }) => i.userId)).toContain(user.id);
    const second = await callHandler(
      adminApi,
      'POST',
      `/admin/onboarding/${user.id}/reject`,
      as().admin(),
      { reason: 'again' }
    );
    expect(second.status).toBe(409);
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
