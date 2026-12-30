/**
 * Self-onboarding API gate against REAL PostgreSQL via the real adapters, as
 * `postopcare_app`: a pending/rejected user is refused (403 + accountStatus) by
 * the followup, dose, milestone, chat, doctor-search/connect and care-team
 * endpoints, a pending patient can edit their header and MAX ID until an admin
 * approves, and after approval search/connect work (one primary doctor only).
 *
 * user_status_history rows are append-only, so each run leaves a small audit
 * trail behind; everything else is cleaned up.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertNotPrivileged, type Pool } from '@postopcare/common';
import { handlerWithDeps as adminHandler } from '../functions/admin';
import { makePgAdminDbPort } from '../functions/admin/adapters/pg';
import { handlerWithDeps as chatHandler } from '../functions/chat';
import { makePgChatDbPort } from '../functions/chat/adapters/pg';
import { handlerWithDeps as doseHandler } from '../functions/dose';
import { makePgDoseDbPort } from '../functions/dose/adapters/pg';
import { makePgDoseSystemCardPoster } from '../functions/dose/adapters/pg-system-card';
import { handlerWithDeps as followupHandler } from '../functions/followup';
import { makePgFollowupDbPort, makePgHospitalLookup } from '../functions/followup/adapters/pg';
import { makePgReminderCanceller } from '../functions/followup/adapters/pg-reminders';
import { makePgFollowupSystemCardPoster } from '../functions/followup/adapters/pg-system-card';
import { DbHospitalPort } from '../functions/followup/ports/hospital';
import {
  FakeS3,
  FakeUploadIntentCache,
  defaultConfig,
} from '../functions/followup/__tests__/fakes';
import { handlerWithDeps as milestoneHandler } from '../functions/milestone';
import { makePgMilestoneDbPort } from '../functions/milestone/adapters/pg';
import { handlerWithDeps as onboardingHandler } from '../functions/onboarding';
import { makePgOnboardingDbPort } from '../functions/onboarding/adapters/pg';
import { DEFAULT_CONFIG as ONBOARDING_CONFIG } from '../functions/onboarding/factory';
import { handlerWithDeps as patientHandler } from '../functions/patient';
import { makePgPatientDbPort } from '../functions/patient/adapters/pg';
import { VIRTUAL_HOSPITAL_ID, makeAdminPool, makeAppPool, rows } from './db';
import { callHandler, type Principal } from './world';

const run = randomUUID().slice(0, 8);
const logger = { info: () => {}, warn: () => {}, error: () => {} };
const adminUser = randomUUID();
const hospital = randomUUID();
const createdUsers: string[] = [adminUser];
const createdPatients: string[] = [];
const counters = new Map<string, number>();

let admin: Pool;
let app: Pool;
let apis: Record<string, (e: unknown) => Promise<{ statusCode: number; body: string }>>;

type Signed = { id: string; patientId: string | null; principal: Principal };

async function signup(role: 'patient' | 'doctor', name: string): Promise<Signed> {
  const id = randomUUID();
  createdUsers.push(id);
  const r = await app.query('SELECT * FROM auth_signup_user($1, $2, $3, NULL, $4)', [
    id,
    role,
    name,
    `+9100${Math.floor(Math.random() * 1e9)}`,
  ]);
  const patientId = (r.rows[0].linked_patient_id as string | null) ?? null;
  if (patientId) createdPatients.push(patientId);
  return {
    id,
    patientId,
    principal: { userId: id, role, ...(patientId ? { patientId } : {}) },
  };
}

async function seedActiveDoctor(name: string): Promise<string> {
  const id = randomUUID();
  createdUsers.push(id);
  await admin.query(
    `INSERT INTO users (id, role, display_name, email, status) VALUES ($1,'doctor',$2,$3,'active')`,
    [id, name, `${id}@api-it.invalid`]
  );
  await admin.query(
    `INSERT INTO hospital_doctor_affiliations (doctor_id, hospital_id, status, is_primary, granted_by)
     VALUES ($1,$2,'active',true,$3)`,
    [id, hospital, adminUser]
  );
  return id;
}

const adminP = (): Principal => ({ userId: adminUser, role: 'admin' });
const call = (
  api: string,
  method: string,
  path: string,
  p: Principal,
  body?: unknown,
  query?: Record<string, string>
) => callHandler(apis[api], method, path, p, body, query);

beforeAll(async () => {
  admin = makeAdminPool();
  app = makeAppPool(8);
  await assertNotPrivileged(app);
  await admin.query(
    `INSERT INTO users (id, role, display_name, email, status) VALUES ($1,'admin','Api Admin',$2,'active')`,
    [adminUser, `${adminUser}@api-it.invalid`]
  );
  await admin.query(
    `INSERT INTO hospitals (id, hospital_code, hospital_name, hospital_type, status, created_by)
     VALUES ($1,$2,$3,'general','active',$4)`,
    [hospital, `G${run}`, `Api Gate Hospital ${run}`, adminUser]
  );
  const ids = { uuid: () => randomUUID() };
  const clock = { now: () => new Date() };
  apis = {
    admin: adminHandler({
      db: makePgAdminDbPort(app),
      clock,
      ids,
      logger,
      config: { defaultPageSize: 25, maxPageSize: 100 },
    }),
    chat: chatHandler({
      db: makePgChatDbPort(app),
      connections: { connectionFor: async () => null, push: async () => true },
      queue: { chatMessageReceived: async () => {} },
      ids,
      clock,
      logger,
    }),
    dose: doseHandler({
      db: makePgDoseDbPort(app),
      systemCards: makePgDoseSystemCardPoster(app),
      clock,
      ids,
      logger,
    }),
    followup: followupHandler({
      db: makePgFollowupDbPort(app),
      hospital: new DbHospitalPort(makePgHospitalLookup(app)),
      s3: new FakeS3(),
      uploadIntents: new FakeUploadIntentCache(),
      audit: { write: async () => {} },
      reminders: makePgReminderCanceller(app),
      systemCards: makePgFollowupSystemCardPoster(app),
      clock,
      ids,
      logger,
      config: { ...defaultConfig },
    }),
    milestone: milestoneHandler({
      db: makePgMilestoneDbPort(app),
      ids,
      clock,
      logger,
      config: { tzOffsetMinutes: 330 },
    }),
    onboarding: onboardingHandler({
      db: makePgOnboardingDbPort(app),
      counter: {
        incrWithExpire: async (key) => {
          const n = (counters.get(key) ?? 0) + 1;
          counters.set(key, n);
          return n;
        },
      },
      logger,
      config: { ...ONBOARDING_CONFIG },
    }),
    patient: patientHandler({ db: makePgPatientDbPort(app), clock, ids, logger }),
  };
});

afterAll(async () => {
  await admin.query('DELETE FROM doctor_patient_assignments WHERE patient_id = ANY($1)', [
    createdPatients,
  ]);
  await admin.query('DELETE FROM patients WHERE id = ANY($1)', [createdPatients]);
  await admin.query('DELETE FROM hospital_doctor_affiliations WHERE doctor_id = ANY($1)', [
    createdUsers,
  ]);
  await admin.query('DELETE FROM hospitals WHERE id = $1', [hospital]);
  await admin.query('DELETE FROM users WHERE id = ANY($1)', [createdUsers]);
  await app.end();
  await admin.end();
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function expectGated(r: { status: number; json: Record<string, any> }, status: string) {
  expect(r.status).toBe(403);
  expect(r.json.error.code).toBe('FORBIDDEN');
  expect(r.json.error.details).toEqual({ accountStatus: status });
}

describe('pending and rejected users are refused by the API', () => {
  it.each(['pending_review', 'rejected'])(
    'a %s patient gets 403 with accountStatus',
    async (st) => {
      const p = await signup('patient', `Gate Patient ${run} ${st}`);
      if (st === 'rejected') {
        await app.query('SELECT 1'); // keep the pool warm; review below uses the admin API
        const r = await call('admin', 'POST', `/admin/onboarding/${p.id}/reject`, adminP(), {
          reason: 'Details do not match',
        });
        expect(r.status).toBe(200);
      }
      const pid = p.patientId as string;
      expectGated(await call('followup', 'GET', '/followup/rows', p.principal), st);
      expectGated(
        await call('followup', 'POST', '/followup/rows', p.principal, {
          ppDate: '2026-06-01',
          engagementHospitalId: VIRTUAL_HOSPITAL_ID,
        }),
        st
      );
      expectGated(
        await call('dose', 'GET', `/followup/rows/${randomUUID()}/dose-changes`, p.principal),
        st
      );
      expectGated(await call('milestone', 'GET', '/milestones', p.principal), st);
      expectGated(await call('chat', 'GET', `/chat/threads/${pid}`, p.principal), st);
      expectGated(await call('patient', 'GET', `/patients/${pid}/care-team`, p.principal), st);
      expectGated(
        await call('onboarding', 'GET', '/onboarding/doctors', p.principal, undefined, { q: 'Dr' }),
        st
      );
      expectGated(
        await call('onboarding', 'POST', '/onboarding/connect-doctor', p.principal, {
          doctorId: randomUUID(),
        }),
        st
      );
    }
  );

  it('a pending doctor gets 403 on the dashboard, followup and dose endpoints', async () => {
    const d = await signup('doctor', `Gate Doctor ${run}`);
    expectGated(await call('patient', 'GET', '/patients', d.principal), 'pending_review');
    expectGated(
      await call('followup', 'GET', `/followup/patients/${randomUUID()}/rows`, d.principal),
      'pending_review'
    );
    expectGated(
      await call('dose', 'GET', `/followup/rows/${randomUUID()}/dose-changes`, d.principal),
      'pending_review'
    );
  });
});

describe('disabled users are refused by the patient API', () => {
  it('a disabled patient and caregiver get 403 on get, list and update of the chart', async () => {
    const pid = randomUUID();
    const pu = randomUUID();
    const cg = randomUUID();
    createdUsers.push(pu, cg);
    createdPatients.push(pid);
    await admin.query(`INSERT INTO patients (id, name, max_id) VALUES ($1,$2,$3)`, [
      pid,
      `Disabled ${run}`,
      `DIS-${pid}`,
    ]);
    await admin.query(
      `INSERT INTO users (id, role, display_name, email, status, linked_patient_id) VALUES
         ($1,'patient','Dis P',$3,'active',$5), ($2,'caregiver','Dis C',$4,'active',$5)`,
      [pu, cg, `${pu}@api-it.invalid`, `${cg}@api-it.invalid`, pid]
    );
    const principals: Principal[] = [
      { userId: pu, role: 'patient', patientId: pid },
      { userId: cg, role: 'caregiver', patientId: pid },
    ];
    for (const p of principals) {
      expect((await call('patient', 'GET', `/patients/${pid}`, p)).status).toBe(200);
    }
    await admin.query(`UPDATE users SET status = 'disabled' WHERE id = ANY($1)`, [[pu, cg]]);
    for (const p of principals) {
      expectGated(await call('patient', 'GET', `/patients/${pid}`, p), 'disabled');
      expectGated(await call('patient', 'GET', '/patients', p), 'disabled');
      expectGated(
        await call('patient', 'PATCH', `/patients/${pid}`, p, { phoneNumber: '+910000000000' }),
        'disabled'
      );
    }
    const [row] = await rows<{ phone_number: string | null }>(
      admin,
      'SELECT phone_number FROM patients WHERE id = $1',
      [pid]
    );
    expect(row.phone_number).toBeNull();
  });
});
describe('header self-edit until approval, then search and connect', () => {
  it('walks sign-up, edit, approval, lock, search, connect and a second connect', async () => {
    const doctorId = await seedActiveDoctor(`Dr Searchable ${run}`);
    const p = await signup('patient', `Walk Patient ${run}`);
    const pid = p.patientId as string;
    const maxId = `SELF-${run}`;

    // Pending: the patient reads their own chart and edits header + MAX ID.
    expect((await call('patient', 'GET', `/patients/${pid}`, p.principal)).status).toBe(200);
    const edit = await call('patient', 'PATCH', `/patients/${pid}`, p.principal, {
      name: `Walk Patient Edited ${run}`,
      ageYears: 6,
      sex: 'F',
      dateOfOperation: '2026-02-02',
      diagnosis: 'Biliary atresia',
      histopathology: 'Cirrhosis',
      anastomosisType: 'Roux-en-Y',
      procedureHospitalId: hospital,
      maxId,
    });
    expect(edit.status).toBe(200);
    expect(edit.json.data.maxId).toBe(maxId);
    expect(edit.json.data.procedureHospitalId).toBe(hospital);

    // primary doctor is never patient-editable.
    const tryPrimary = await call('patient', 'PATCH', `/patients/${pid}`, p.principal, {
      primaryDoctorId: doctorId,
    });
    expect(tryPrimary.status).toBe(403);

    // A duplicate MAX ID is a 409 on maxId.
    const other = await signup('patient', `Walk Other ${run}`);
    const dup = await call(
      'patient',
      'PATCH',
      `/patients/${other.patientId as string}`,
      other.principal,
      { maxId }
    );
    expect(dup.status).toBe(409);
    expect(dup.json.error.details).toEqual({ field: 'maxId' });

    // Approval locks the header.
    const approved = await call('admin', 'POST', `/admin/onboarding/${p.id}/approve`, adminP());
    expect(approved.status).toBe(200);
    for (const body of [{ name: 'Nope' }, { maxId: `X-${run}` }, { diagnosis: 'Nope' }]) {
      const locked = await call('patient', 'PATCH', `/patients/${pid}`, p.principal, body);
      expect(locked.status).toBe(403);
    }
    expect(
      (await call('patient', 'PATCH', `/patients/${pid}`, p.principal, { reminderOptOut: true }))
        .status
    ).toBe(200);

    // Search returns only name and hospital fields; connect links once.
    const found = await call('onboarding', 'GET', '/onboarding/doctors', p.principal, undefined, {
      q: `Searchable ${run}`,
    });
    expect(found.status).toBe(200);
    expect(found.json.data.doctors).toEqual([
      {
        doctorId,
        displayName: `Dr Searchable ${run}`,
        hospitalId: hospital,
        hospitalName: `Api Gate Hospital ${run}`,
      },
    ]);
    const connect = await call('onboarding', 'POST', '/onboarding/connect-doctor', p.principal, {
      doctorId,
    });
    expect(connect.status).toBe(200);
    const [chart] = await rows<{ primary_doctor_id: string }>(
      admin,
      'SELECT primary_doctor_id FROM patients WHERE id = $1',
      [pid]
    );
    expect(chart.primary_doctor_id).toBe(doctorId);
    const again = await call('onboarding', 'POST', '/onboarding/connect-doctor', p.principal, {
      doctorId,
    });
    expect(again.status).toBe(409);
    expect(again.json.error.code).toBe('CONFLICT');

    // Gate lifted: the active patient reaches the previously gated endpoints.
    expect((await call('followup', 'GET', '/followup/rows', p.principal)).status).toBe(200);
    expect((await call('milestone', 'GET', '/milestones', p.principal)).status).toBe(200);
    expect((await call('patient', 'GET', `/patients/${pid}/care-team`, p.principal)).status).toBe(
      200
    );
  });

  it('a rejected patient edits the header, re-applies and returns to pending_review', async () => {
    const p = await signup('patient', `Reapply Patient ${run}`);
    const pid = p.patientId as string;
    expect(
      (
        await call('admin', 'POST', `/admin/onboarding/${p.id}/reject`, adminP(), {
          reason: 'Please add your MAX ID',
        })
      ).status
    ).toBe(200);
    const status = await call('onboarding', 'GET', '/onboarding/status', p.principal);
    expect(status.json.data).toEqual({
      status: 'rejected',
      role: 'patient',
      rejectionReason: 'Please add your MAX ID',
    });
    const edit = await call('patient', 'PATCH', `/patients/${pid}`, p.principal, {
      maxId: `RE-${run}`,
    });
    expect(edit.status).toBe(200);
    const re = await call('onboarding', 'POST', '/onboarding/reapply', p.principal);
    expect(re.status).toBe(200);
    expect(re.json.data).toEqual({ status: 'pending_review' });
    const queue = await call('admin', 'GET', '/admin/onboarding/queue', adminP());
    expect(queue.json.data.items.map((i: { userId: string }) => i.userId)).toContain(p.id);
  });
});
