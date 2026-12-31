/**
 * Patient domain against REAL PostgreSQL. Drives the actual patient Lambda
 * handler (`handlerWithDeps`) with the real pg adapter, connecting as
 * `postopcare_app` (subject to RLS). Fixtures are seeded/cleaned with the
 * superuser pool; every id is random so runs never collide.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertNotPrivileged, withRlsTransaction, type Pool } from '@postopcare/common';
import { handlerWithDeps } from '../functions/patient';
import { makePgPatientDbPort } from '../functions/patient/adapters/pg';
import { VIRTUAL_HOSPITAL_ID, makeAdminPool, makeAppPool, rows } from './db';

const run = randomUUID().slice(0, 8);
const id = {
  adminUser: randomUUID(),
  doctor1: randomUUID(), // assigned to patients A and C
  doctor2: randomUUID(), // assigned to nobody
  patientUserA: randomUUID(),
  patientUserB: randomUUID(),
  patientA: randomUUID(),
  patientB: randomUUID(),
  patientC: randomUUID(),
  hospital: randomUUID(),
  hospital2: randomUUID(),
};
const maxIds = { A: `IT-A-${run}`, B: `IT-B-${run}`, C: `IT-C-${run}`, created: `IT-N-${run}` };
const createdPatientIds: string[] = [];

type Principal = { userId: string; role: string; patientId?: string };
const as = {
  admin: (): Principal => ({ userId: id.adminUser, role: 'admin' }),
  doctor1: (): Principal => ({ userId: id.doctor1, role: 'doctor' }),
  doctor2: (): Principal => ({ userId: id.doctor2, role: 'doctor' }),
  patientA: (): Principal => ({
    userId: id.patientUserA,
    role: 'patient',
    patientId: id.patientA,
  }),
};

let admin: Pool;
let app: Pool;
let handler: ReturnType<typeof handlerWithDeps>;

async function call(
  method: string,
  path: string,
  principal: Principal,
  body?: unknown,
  query?: Record<string, string>
) {
  const res = await handler({
    httpMethod: method,
    path,
    headers: {},
    body: body === undefined ? null : JSON.stringify(body),
    queryStringParameters: query ?? null,
    requestContext: { authorizer: { lambda: { ...principal } } },
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const json = JSON.parse(res.body) as Record<string, any>;
  return { status: res.statusCode, json, raw: res.body };
}

/** All spec §7.1 header fields. */
const fullChart = (maxId: string) => ({
  name: 'Integration Patient',
  ageYears: 4.5,
  sex: 'F',
  maxId,
  photoUrl: 'https://example.invalid/photo.png',
  dateOfOperation: '2026-05-26',
  diagnosis: 'DCLD',
  histopathology: 'Biliary Cirrhosis',
  anastomosisType: 'Roux-en-Y',
  contactEmail: 'it-contact@example.invalid',
  phoneNumber: '+919000000001',
  whatsappNumber: '+919000000002',
  reminderPreferences: { smsEnabled: false, whatsappEnabled: true, timezone: 'Asia/Dubai' },
  reminderOptOut: true,
  procedureHospitalId: id.hospital,
  defaultFollowupHospitalId: id.hospital2,
  primaryDoctorId: id.doctor1,
});

async function seedRow(
  patientId: string,
  ppDate: string,
  status: 'draft' | 'pending' | 'reviewed',
  hospitalId: string
) {
  await admin.query(
    `INSERT INTO follow_up_rows
       (id, patient_id, pp_date, status, lab_values, engagement_hospital_id, engagement_hospital_name)
     VALUES ($1,$2,$3,$4,'{"hb":10}',$5,'Seeded')`,
    [randomUUID(), patientId, ppDate, status, hospitalId]
  );
}

beforeAll(async () => {
  admin = makeAdminPool();
  app = makeAppPool();
  await assertNotPrivileged(app);
  handler = handlerWithDeps({
    db: makePgPatientDbPort(app),
    clock: { now: () => new Date() },
    ids: { uuid: () => randomUUID() },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  });
  const email = (u: string) => `${u}@patient-it.invalid`;
  await admin.query(
    `INSERT INTO users (id, role, display_name, email, status) VALUES
       ($1,'admin','IT Admin',$6,'active'), ($2,'doctor','IT Doctor 1',$7,'active'), ($3,'doctor','IT Doctor 2',$8,'active'),
       ($4,'patient','IT Patient User A',$9,'active'), ($5,'patient','IT Patient User B',$10,'active')`,
    [
      id.adminUser,
      id.doctor1,
      id.doctor2,
      id.patientUserA,
      id.patientUserB,
      ...[id.adminUser, id.doctor1, id.doctor2, id.patientUserA, id.patientUserB].map(email),
    ]
  );
  await admin.query(
    `INSERT INTO hospitals (id, hospital_code, hospital_name, hospital_type, created_by) VALUES
       ($1,$3,'IT Hospital One','general','00000000-0000-0000-0000-000000000001'),
       ($2,$4,'IT Hospital Two','general','00000000-0000-0000-0000-000000000001')`,
    [id.hospital, id.hospital2, `ITH1-${run}`, `ITH2-${run}`]
  );
  await admin.query(
    `INSERT INTO patients (id, name, max_id, primary_doctor_id) VALUES
       ($1,'Pat A',$4,$7), ($2,'Pat B',$5,NULL), ($3,'Pat C',$6,$7)`,
    [id.patientA, id.patientB, id.patientC, maxIds.A, maxIds.B, maxIds.C, id.doctor1]
  );
  await admin.query(
    `INSERT INTO doctor_patient_assignments (doctor_id, patient_id, assigned_by) VALUES
       ($1,$2,$4), ($1,$3,$4)`,
    [id.doctor1, id.patientA, id.patientC, id.adminUser]
  );
  // Patient A: 2 pending (one at hospital 1, one at 2) + 1 draft; patient C: 1 reviewed
  // row only at the Virtual hospital (V21: a draft would be invisible to the doctor); patient B (unassigned) has a pending row at hospital 1.
  await seedRow(id.patientA, '2026-06-01', 'pending', id.hospital);
  await seedRow(id.patientA, '2026-06-08', 'pending', id.hospital2);
  await seedRow(id.patientA, '2026-06-15', 'draft', id.hospital);
  await seedRow(id.patientC, '2026-06-01', 'reviewed', VIRTUAL_HOSPITAL_ID);
  await seedRow(id.patientB, '2026-06-01', 'pending', id.hospital);
});

afterAll(async () => {
  // Cascades remove follow_up_rows and assignments.
  await admin.query('DELETE FROM patients WHERE id = ANY($1)', [
    [id.patientA, id.patientB, id.patientC, ...createdPatientIds],
  ]);
  await admin.query('DELETE FROM users WHERE id = ANY($1)', [
    [id.adminUser, id.doctor1, id.doctor2, id.patientUserA, id.patientUserB],
  ]);
  await admin.query('DELETE FROM hospitals WHERE id = ANY($1)', [[id.hospital, id.hospital2]]);
  await app.end();
  await admin.end();
});

describe('POST /patients + GET /patients/{id} (chart create/read)', () => {
  let createdId = '';

  it('admin creates a chart with ALL header fields and gets 201', async () => {
    const r = await call('POST', '/patients', as.admin(), fullChart(maxIds.created));
    expect(r.status).toBe(201);
    createdId = r.json.data.id;
    createdPatientIds.push(createdId);
    expect(r.json.data).toMatchObject({
      name: 'Integration Patient',
      ageYears: 4.5,
      sex: 'F',
      maxId: maxIds.created,
      photoUrl: 'https://example.invalid/photo.png',
      dateOfOperation: '2026-05-26',
      diagnosis: 'DCLD',
      histopathology: 'Biliary Cirrhosis',
      anastomosisType: 'Roux-en-Y',
      contactEmail: 'it-contact@example.invalid',
      phoneNumber: '+919000000001',
      whatsappNumber: '+919000000002',
      reminderPreferences: { smsEnabled: false, whatsappEnabled: true, timezone: 'Asia/Dubai' },
      reminderOptOut: true,
      procedureHospitalId: id.hospital,
      defaultFollowupHospitalId: id.hospital2,
      primaryDoctorId: id.doctor1,
    });
  });

  it('persists every field, with reminder preferences stored snake_case', async () => {
    const [row] = await rows<Record<string, unknown>>(
      admin,
      `SELECT name, age_years::float8 AS age_years, sex, max_id, photo_url,
              to_char(date_of_operation,'YYYY-MM-DD') AS date_of_operation, diagnosis,
              histopathology, anastomosis_type, contact_email, phone_number, whatsapp_number,
              reminder_preferences, reminder_opt_out, procedure_hospital_id,
              default_followup_hospital_id, primary_doctor_id
         FROM patients WHERE id = $1`,
      [createdId]
    );
    expect(row).toMatchObject({
      name: 'Integration Patient',
      age_years: 4.5,
      sex: 'F',
      max_id: maxIds.created,
      date_of_operation: '2026-05-26',
      diagnosis: 'DCLD',
      reminder_opt_out: true,
      procedure_hospital_id: id.hospital,
      default_followup_hospital_id: id.hospital2,
      primary_doctor_id: id.doctor1,
      reminder_preferences: { sms_enabled: false, whatsapp_enabled: true, timezone: 'Asia/Dubai' },
    });
  });

  it('admin reads the chart back identical to what was created', async () => {
    const r = await call('GET', `/patients/${createdId}`, as.admin());
    expect(r.status).toBe(200);
    expect(r.json.data).toMatchObject({
      id: createdId,
      ageYears: 4.5,
      dateOfOperation: '2026-05-26',
      reminderPreferences: { smsEnabled: false, whatsappEnabled: true, timezone: 'Asia/Dubai' },
    });
  });

  it('defaults the follow-up hospital and reminder preferences when omitted', async () => {
    const body: Record<string, unknown> = fullChart(`IT-D-${run}`);
    delete body.defaultFollowupHospitalId;
    delete body.reminderPreferences;
    delete body.primaryDoctorId;
    const r = await call('POST', '/patients', as.admin(), body);
    expect(r.status).toBe(201);
    createdPatientIds.push(r.json.data.id);
    expect(r.json.data.defaultFollowupHospitalId).toBe(id.hospital);
    expect(r.json.data.reminderPreferences).toEqual({
      smsEnabled: true,
      whatsappEnabled: true,
      timezone: 'Asia/Kolkata',
    });
  });

  it('a duplicate maxId is rejected with 409 (not a raw 500)', async () => {
    const r = await call('POST', '/patients', as.admin(), fullChart(maxIds.created));
    expect(r.status).toBe(409);
    expect(r.json.error.code).toBe('CONFLICT');
  });

  it('an unknown procedureHospitalId (FK violation) is a 400, not a 500, and leaks no value', async () => {
    const r = await call('POST', '/patients', as.admin(), {
      ...fullChart(`IT-FK-${run}`),
      procedureHospitalId: randomUUID(),
    });
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe('VALIDATION_ERROR');
    expect(r.raw).not.toContain(`IT-FK-${run}`);
    const [c] = await rows<{ n: string }>(
      admin,
      'SELECT count(*)::text AS n FROM patients WHERE max_id = $1',
      [`IT-FK-${run}`]
    );
    expect(c.n).toBe('0');
  });

  it('a malformed uuid in a reference field is a 400, not a 500', async () => {
    const r = await call('POST', '/patients', as.admin(), {
      ...fullChart(`IT-BAD-${run}`),
      procedureHospitalId: 'not-a-uuid',
    });
    expect(r.status).toBe(400);
  });

  it('only an admin can create a chart (patient gets 403)', async () => {
    const r = await call('POST', '/patients', as.patientA(), fullChart(`IT-P-${run}`));
    expect(r.status).toBe(403);
  });
});

describe('patient isolation (cross-patient access denied)', () => {
  it('a patient reads their own chart', async () => {
    const r = await call('GET', `/patients/${id.patientA}`, as.patientA());
    expect(r.status).toBe(200);
    expect(r.json.data.id).toBe(id.patientA);
    expect(r.json.data.maxId).toBe(maxIds.A);
  });

  it("a patient cannot read another patient's chart (404, existence not leaked)", async () => {
    const r = await call('GET', `/patients/${id.patientB}`, as.patientA());
    expect(r.status).toBe(404);
    expect(r.raw).not.toContain(maxIds.B);
  });

  it('a patient list contains only their own chart', async () => {
    const r = await call('GET', '/patients', as.patientA());
    expect(r.status).toBe(200);
    expect(r.json.data.patients.map((p: { id: string }) => p.id)).toEqual([id.patientA]);
  });

  it('a malformed id is a 404, not a 500', async () => {
    const r = await call('GET', '/patients/not-a-uuid', as.admin());
    expect(r.status).toBe(404);
  });

  it('a patient updates their own chart and it persists', async () => {
    const r = await call('PATCH', `/patients/${id.patientA}`, as.patientA(), {
      reminderPreferences: { smsEnabled: true, whatsappEnabled: false, timezone: 'Asia/Kolkata' },
      phoneNumber: '+919000000009',
    });
    expect(r.status).toBe(200);
    expect(r.json.data.phoneNumber).toBe('+919000000009');
    const [row] = await rows<{ phone_number: string; reminder_preferences: unknown }>(
      admin,
      'SELECT phone_number, reminder_preferences FROM patients WHERE id = $1',
      [id.patientA]
    );
    expect(row.phone_number).toBe('+919000000009');
    expect(row.reminder_preferences).toEqual({
      sms_enabled: true,
      whatsapp_enabled: false,
      timezone: 'Asia/Kolkata',
    });
  });

  it("a patient cannot update another patient's chart (404) and the row is unchanged", async () => {
    const r = await call('PATCH', `/patients/${id.patientB}`, as.patientA(), {
      diagnosis: 'hijacked',
    });
    expect(r.status).toBe(404);
    const [row] = await rows<{ diagnosis: string | null }>(
      admin,
      'SELECT diagnosis FROM patients WHERE id = $1',
      [id.patientB]
    );
    expect(row.diagnosis).not.toBe('hijacked');
  });

  it('a doctor cannot edit charts (403)', async () => {
    const r = await call('PATCH', `/patients/${id.patientA}`, as.doctor1(), { diagnosis: 'x' });
    expect(r.status).toBe(403);
  });
});

describe('GET /patients as a doctor (dashboard)', () => {
  it('lists only assigned patients with correct pending counts', async () => {
    const r = await call('GET', '/patients', as.doctor1());
    expect(r.status).toBe(200);
    const byId = new Map<string, { pendingSubmissionCount: number; hasPending: boolean }>(
      r.json.data.patients.map(
        (e: { patient: { id: string }; pendingSubmissionCount: number; hasPending: boolean }) => [
          e.patient.id,
          e,
        ]
      )
    );
    expect([...byId.keys()].sort()).toEqual([id.patientA, id.patientC].sort());
    expect(byId.get(id.patientA)).toMatchObject({ pendingSubmissionCount: 2, hasPending: true });
    expect(byId.get(id.patientC)).toMatchObject({ pendingSubmissionCount: 0, hasPending: false });
  });

  it('the hospital filter returns only patients with an engagement at that hospital', async () => {
    const h1 = await call('GET', '/patients', as.doctor1(), undefined, {
      hospital_id: id.hospital,
    });
    expect(h1.json.data.patients.map((e: { patient: { id: string } }) => e.patient.id)).toEqual([
      id.patientA,
    ]);
    const virt = await call('GET', '/patients', as.doctor1(), undefined, {
      hospital_id: VIRTUAL_HOSPITAL_ID,
    });
    expect(virt.json.data.patients.map((e: { patient: { id: string } }) => e.patient.id)).toEqual([
      id.patientC,
    ]);
    const none = await call('GET', '/patients', as.doctor1(), undefined, {
      hospital_id: randomUUID(),
    });
    expect(none.json.data.patients).toEqual([]);
  });

  it('V21: a draft-only engagement is not counted and does not satisfy the hospital filter', async () => {
    // Patient C has a reviewed row at Virtual only; add a draft at hospital 2.
    await seedRow(id.patientC, '2026-07-01', 'draft', id.hospital2);
    const h2 = await call('GET', '/patients', as.doctor1(), undefined, {
      hospital_id: id.hospital2,
    });
    expect(h2.json.data.patients.map((e: { patient: { id: string } }) => e.patient.id)).toEqual([
      id.patientA,
    ]);
    const all = await call('GET', '/patients', as.doctor1());
    const c = all.json.data.patients.find(
      (e: { patient: { id: string } }) => e.patient.id === id.patientC
    );
    expect(c).toMatchObject({ pendingSubmissionCount: 0, hasPending: false });
  });

  it('an unassigned doctor sees no patients', async () => {
    const r = await call('GET', '/patients', as.doctor2());
    expect(r.status).toBe(200);
    expect(r.json.data.patients).toEqual([]);
  });

  it('a malformed hospital_id filter yields an empty list, not a 500', async () => {
    const r = await call('GET', '/patients', as.doctor1(), undefined, { hospital_id: 'nope' });
    expect(r.status).toBe(200);
    expect(r.json.data.patients).toEqual([]);
  });
});

describe('V18: primary_doctor_id / procedure_hospital_id are admin-only', () => {
  const snapshot = async (patientId: string) =>
    (
      await rows<{ primary_doctor_id: string | null; procedure_hospital_id: string | null }>(
        admin,
        'SELECT primary_doctor_id, procedure_hospital_id FROM patients WHERE id = $1',
        [patientId]
      )
    )[0];
  /** Raw UPDATE as `postopcare_app` with a chosen RLS context (bypasses the API guard). */
  async function rawUpdate(
    role: string,
    patientId: string | null,
    sql: string,
    params: unknown[]
  ): Promise<{ code?: string; constraint?: string; rowCount?: number }> {
    const c = await app.connect();
    try {
      await c.query('BEGIN');
      await c.query(
        `SELECT set_config('app.current_user_id',$1,true),
                set_config('app.current_role',$2,true),
                set_config('app.current_patient_id',$3,true)`,
        [role === 'admin' ? id.adminUser : id.patientUserA, role, patientId ?? '']
      );
      try {
        const r = await c.query(sql, params);
        return { rowCount: r.rowCount ?? 0 };
      } catch (e) {
        const err = e as { code?: string; constraint?: string };
        return { code: err.code, constraint: err.constraint };
      } finally {
        await c.query('ROLLBACK');
      }
    } finally {
      c.release();
    }
  }
  it('API: a patient self-assigning a primary doctor is 403 and the row is unchanged', async () => {
    const before = await snapshot(id.patientA);
    const r = await call('PATCH', `/patients/${id.patientA}`, as.patientA(), {
      primaryDoctorId: id.doctor2,
    });
    expect(r.status).toBe(403);
    expect(r.json.error.code).toBe('FORBIDDEN');
    expect(await snapshot(id.patientA)).toEqual(before);
  });
  it('API: a patient changing procedureHospitalId is 403 and the row is unchanged', async () => {
    const before = await snapshot(id.patientA);
    const r = await call('PATCH', `/patients/${id.patientA}`, as.patientA(), {
      procedureHospitalId: id.hospital2,
    });
    expect(r.status).toBe(403);
    expect(await snapshot(id.patientA)).toEqual(before);
  });
  it('API: re-sending the unchanged values succeeds (200)', async () => {
    const before = await snapshot(id.patientA);
    const r = await call('PATCH', `/patients/${id.patientA}`, as.patientA(), {
      primaryDoctorId: before.primary_doctor_id,
      phoneNumber: '+919000000010',
    });
    expect(r.status).toBe(200);
    expect(r.json.data.phoneNumber).toBe('+919000000010');
    expect((await snapshot(id.patientA)).primary_doctor_id).toBe(before.primary_doctor_id);
  });
  it('API: an admin can change both columns', async () => {
    const r = await call('PATCH', `/patients/${id.patientC}`, as.admin(), {
      primaryDoctorId: id.doctor2,
      procedureHospitalId: id.hospital2,
    });
    expect(r.status).toBe(200);
    const after = await snapshot(id.patientC);
    expect(after.primary_doctor_id).toBe(id.doctor2);
    expect(after.procedure_hospital_id).toBe(id.hospital2);
  });
  it('DB: a patient-context raw UPDATE of primary_doctor_id fails with 42501', async () => {
    const r = await rawUpdate(
      'patient',
      id.patientA,
      'UPDATE patients SET primary_doctor_id = $2 WHERE id = $1',
      [id.patientA, id.doctor2]
    );
    expect(r.code).toBe('42501');
    expect(r.constraint).toBe('patients_admin_only_columns');
  });
  it('DB: a patient-context raw UPDATE of procedure_hospital_id fails with 42501', async () => {
    const r = await rawUpdate(
      'patient',
      id.patientA,
      'UPDATE patients SET procedure_hospital_id = $2 WHERE id = $1',
      [id.patientA, id.hospital2]
    );
    expect(r.code).toBe('42501');
  });
  it('DB: clearing primary_doctor_id to NULL as a patient also fails', async () => {
    const r = await rawUpdate(
      'patient',
      id.patientA,
      'UPDATE patients SET primary_doctor_id = NULL WHERE id = $1',
      [id.patientA]
    );
    expect(r.code).toBe('42501');
  });
  it('DB: a doctor-role session (no patient scope) cannot change them either', async () => {
    const r = await rawUpdate(
      'doctor',
      null,
      'UPDATE patients SET primary_doctor_id = $2 WHERE id = $1',
      [id.patientA, id.doctor2]
    );
    // Either RLS hides the row (0 rows) or the trigger rejects; never a change.
    expect(r.code === '42501' || r.rowCount === 0).toBe(true);
  });
  it('DB: a patient re-sending the same value succeeds (not a change)', async () => {
    const before = await snapshot(id.patientA);
    const r = await rawUpdate(
      'patient',
      id.patientA,
      'UPDATE patients SET primary_doctor_id = $2, procedure_hospital_id = $3 WHERE id = $1',
      [id.patientA, before.primary_doctor_id, before.procedure_hospital_id]
    );
    expect(r.code).toBeUndefined();
    expect(r.rowCount).toBe(1);
  });
  it('DB: a patient can still update other columns', async () => {
    const r = await rawUpdate(
      'patient',
      id.patientA,
      'UPDATE patients SET phone_number = $2 WHERE id = $1',
      [id.patientA, '+919000000111']
    );
    expect(r.rowCount).toBe(1);
  });
  it('DB: an admin-context raw UPDATE of both columns succeeds', async () => {
    const r = await rawUpdate(
      'admin',
      null,
      'UPDATE patients SET primary_doctor_id = $2, procedure_hospital_id = $3 WHERE id = $1',
      [id.patientB, id.doctor2, id.hospital2]
    );
    expect(r.code).toBeUndefined();
    expect(r.rowCount).toBe(1);
  });
});
describe('GET /patients/{id}/care-team', () => {
  beforeAll(async () => {
    // care_team_user_ids returns active accounts only.
    await admin.query(`UPDATE users SET status = 'active' WHERE id = $1`, [id.doctor1]);
    await admin.query(
      `INSERT INTO hospital_doctor_affiliations (doctor_id, hospital_id, is_primary, status, granted_by)
       VALUES ($1,$2,TRUE,'active','00000000-0000-0000-0000-000000000001')`,
      [id.doctor1, id.hospital]
    );
  });
  it('returns the primary doctor to the patient, the assigned doctor, and admin', async () => {
    const patientView = await call('GET', `/patients/${id.patientA}/care-team`, as.patientA());
    expect(patientView.status).toBe(200);
    expect(patientView.json.data.doctors).toEqual([
      {
        doctorId: id.doctor1,
        displayName: 'IT Doctor 1',
        isPrimary: true,
        hospitalId: id.hospital,
        hospitalName: 'IT Hospital One',
      },
    ]);
    const doctorView = await call('GET', `/patients/${id.patientA}/care-team`, as.doctor1());
    expect(doctorView.json.data.doctors).toHaveLength(1);
    expect(doctorView.json.data.doctors[0].displayName).toBe('IT Doctor 1');
    const adminView = await call('GET', `/patients/${id.patientA}/care-team`, as.admin());
    expect(adminView.status).toBe(200);
  });
  it('is a 404 for another patient and for an unassigned doctor', async () => {
    const otherPatient = await call('GET', `/patients/${id.patientA}/care-team`, {
      userId: id.patientUserB,
      role: 'patient',
      patientId: id.patientB,
    });
    expect(otherPatient.status).toBe(404);
    const unassigned = await call('GET', `/patients/${id.patientA}/care-team`, as.doctor2());
    expect(unassigned.status).toBe(404);
  });
});
describe('V35 care_team_doctors (definer function)', () => {
  const callFn = (userId: string, role: string, patientId: string | null, target: string) =>
    withRlsTransaction(app, { userId, role: role as 'doctor', patientId }, (c) =>
      c.query('SELECT * FROM care_team_doctors($1)', [target])
    );
  it('refuses a doctor who is not on the care team with 42501', async () => {
    await expect(callFn(id.doctor2, 'doctor', null, id.patientA)).rejects.toMatchObject({
      code: '42501',
    });
  });
  it("refuses another patient's session with 42501", async () => {
    await expect(
      callFn(id.patientUserB, 'patient', id.patientB, id.patientA)
    ).rejects.toMatchObject({ code: '42501' });
  });
  it('lets a care-team doctor read the names but a doctor still cannot SELECT other users', async () => {
    const res = await callFn(id.doctor1, 'doctor', null, id.patientA);
    expect(res.rows.map((r) => r.display_name)).toEqual(['IT Doctor 1']);
    const direct = await withRlsTransaction(
      app,
      { userId: id.doctor2, role: 'doctor', patientId: null },
      (c) => c.query('SELECT display_name FROM users WHERE id = $1', [id.doctor1])
    );
    expect(direct.rows).toEqual([]);
  });
});
describe('date validation at the API boundary', () => {
  it.each([
    ['year 40210', '40210-02-20'],
    ['a future date', '2099-01-01'],
  ])('POST /patients rejects dateOfOperation with %s (400, nothing stored)', async (_n, date) => {
    const maxId = `IT-D-${run}-${date}`;
    const r = await call('POST', '/patients', as.admin(), {
      ...fullChart(maxId),
      dateOfOperation: date,
    });
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe('VALIDATION_ERROR');
    expect(r.json.error.details.field).toBe('dateOfOperation');
    expect(await rows(admin, 'SELECT 1 FROM patients WHERE max_id = $1', [maxId])).toEqual([]);
  });
  it('V37: the database also rejects an out-of-range date and age (backstop)', async () => {
    await expect(
      admin.query(`UPDATE patients SET date_of_operation = '5000-01-01' WHERE id = $1`, [
        id.patientB,
      ])
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      admin.query('UPDATE patients SET age_years = 200 WHERE id = $1', [id.patientB])
    ).rejects.toMatchObject({ code: '23514' });
  });
});
