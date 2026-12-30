/**
 * Self-onboarding migrations V30-V32 against REAL PostgreSQL, as the
 * least-privilege `postopcare_app` role (subject to RLS). Fixtures are seeded and
 * cleaned with the superuser pool; every id is random so runs never collide.
 *
 *   V31 user_status_history is append-only (also for the superuser); restrictive
 *       activity gates hide PHI from non-active users; header-field trigger
 *       relaxation applies only while the patient is pending_review/rejected
 *   V32 signup / profile / re-apply / review / search / connect definers
 *
 * user_status_history rows cannot be deleted (that is the point), so each run
 * leaves its small audit trail behind.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertNotPrivileged, withRlsTransaction, type Pool } from '@postopcare/common';
import { VIRTUAL_HOSPITAL_ID, makeAdminPool, makeAppPool, rows } from './db';

const run = randomUUID().slice(0, 8);
const tag = `Zq${run}`;
type Ctx = {
  userId: string;
  role: 'patient' | 'caregiver' | 'doctor' | 'admin';
  patientId: string | null;
};
type Signed = { id: string; patientId: string | null };

const adminUser = randomUUID();
const hospitalA = randomUUID();
const hospitalOff = randomUUID();
const createdUsers: string[] = [adminUser];
const createdPatients: string[] = [];
const createdHospitals: string[] = [hospitalA, hospitalOff];

let admin: Pool;
let app: Pool;

const ctxAdmin = (): Ctx => ({ userId: adminUser, role: 'admin', patientId: null });
const ctxDoctor = (s: Signed): Ctx => ({ userId: s.id, role: 'doctor', patientId: null });
const ctxPatient = (s: Signed): Ctx => ({ userId: s.id, role: 'patient', patientId: s.patientId });
const asApp = (ctx: Ctx, sql: string, params: unknown[] = []) =>
  withRlsTransaction(app, ctx, (c) => c.query(sql, params));
const asAppRows = async <T = Record<string, unknown>>(
  ctx: Ctx,
  sql: string,
  params: unknown[] = []
) => (await asApp(ctx, sql, params)).rows as T[];
const count = async (ctx: Ctx, table: string, where: string, param: unknown) =>
  (
    await asAppRows<{ n: number }>(ctx, `SELECT count(*)::int AS n FROM ${table} WHERE ${where}`, [
      param,
    ])
  )[0].n;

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
  return { id, patientId };
}
async function seedActiveDoctor(name: string, hospital: string | null, affStatus = 'active') {
  const id = randomUUID();
  createdUsers.push(id);
  await admin.query(
    `INSERT INTO users (id, role, display_name, email, status) VALUES ($1,'doctor',$2,$3,'active')`,
    [id, name, `${id}@onb-it.invalid`]
  );
  if (hospital) {
    await admin.query(
      `INSERT INTO hospital_doctor_affiliations (doctor_id, hospital_id, status, is_primary, granted_by)
       VALUES ($1,$2,$3,true,$4)`,
      [id, hospital, affStatus, adminUser]
    );
  }
  return { id, patientId: null } as Signed;
}
async function seedActivePatient(name: string): Promise<Signed> {
  const id = randomUUID();
  const patientId = randomUUID();
  createdUsers.push(id);
  createdPatients.push(patientId);
  await admin.query(`INSERT INTO patients (id, name, max_id) VALUES ($1,$2,$3)`, [
    patientId,
    name,
    `ONB-${patientId}`,
  ]);
  await admin.query(
    `INSERT INTO users (id, role, display_name, email, status, linked_patient_id)
     VALUES ($1,'patient',$2,$3,'active',$4)`,
    [id, name, `${id}@onb-it.invalid`, patientId]
  );
  return { id, patientId };
}
const review = (id: string, decision: string, reason: string | null) =>
  asApp(ctxAdmin(), 'SELECT admin_review_user($1,$2,$3) AS s', [id, decision, reason]);
const statusOf = async (id: string) =>
  (await rows<{ status: string }>(admin, 'SELECT status FROM users WHERE id = $1', [id]))[0].status;
const history = (id: string) =>
  rows<{ from_status: string | null; to_status: string; reason: string | null }>(
    admin,
    'SELECT from_status, to_status, reason FROM user_status_history WHERE user_id = $1 ORDER BY created_at, id',
    [id]
  );

beforeAll(async () => {
  admin = makeAdminPool();
  app = makeAppPool();
  await assertNotPrivileged(app);
  await admin.query(
    `INSERT INTO users (id, role, display_name, email, status) VALUES ($1,'admin','Onb Admin',$2,'active')`,
    [adminUser, `${adminUser}@onb-it.invalid`]
  );
  await admin.query(
    `INSERT INTO hospitals (id, hospital_code, hospital_name, hospital_type, status, created_by) VALUES
       ($1,$3,$6,'general','active',$2), ($4,$5,$7,'general','inactive',$2)`,
    [
      hospitalA,
      adminUser,
      `A${run}`,
      hospitalOff,
      `O${run}`,
      `Onb Hospital A ${run}`,
      `Onb Hospital Off ${run}`,
    ]
  );
});
afterAll(async () => {
  await admin.query('DELETE FROM doctor_patient_assignments WHERE patient_id = ANY($1)', [
    createdPatients,
  ]);
  await admin.query('DELETE FROM patients WHERE id = ANY($1)', [createdPatients]);
  await admin.query('DELETE FROM hospital_doctor_affiliations WHERE doctor_id = ANY($1)', [
    createdUsers,
  ]);
  await admin.query('DELETE FROM auth_identities WHERE user_id = ANY($1)', [createdUsers]);
  await admin.query('DELETE FROM hospitals WHERE id = ANY($1)', [createdHospitals]);
  await admin.query('DELETE FROM users WHERE id = ANY($1)', [createdUsers]);
  await app.end();
  await admin.end();
});

describe('V32 sign-up', () => {
  it('creates a pending_review patient with a linked placeholder chart and a history row', async () => {
    const p = await signup('patient', `${tag} signup`);
    expect(await statusOf(p.id)).toBe('pending_review');
    const [chart] = await rows<{ max_id: string; name: string }>(
      admin,
      'SELECT max_id, name FROM patients WHERE id = $1',
      [p.patientId]
    );
    expect(chart.max_id).toMatch(/^PENDING-[0-9a-f]{12}$/);
    expect(chart.name).toBe(`${tag} signup`);
    expect(await history(p.id)).toEqual([
      { from_status: null, to_status: 'pending_review', reason: 'signup' },
    ]);
  });
  it('creates a pending_review doctor without a chart; admin and caregiver are refused (22023)', async () => {
    const d = await signup('doctor', `${tag} doc signup`);
    expect(await statusOf(d.id)).toBe('pending_review');
    expect(d.patientId).toBeNull();
    for (const role of ['admin', 'caregiver']) {
      await expect(
        app.query('SELECT * FROM auth_signup_user($1,$2,$3,NULL,$4)', [
          randomUUID(),
          role,
          'x',
          '+910000000',
        ])
      ).rejects.toMatchObject({ code: '22023' });
    }
  });
});

describe('RLS activity gate: pending and rejected patients', () => {
  let p: Signed;
  let thread: string;
  beforeAll(async () => {
    p = await signup('patient', `${tag} gate`);
    const pid = p.patientId as string;
    thread = randomUUID();
    await admin.query(
      `INSERT INTO follow_up_rows (patient_id, pp_date, status, lab_values, patient_reported_doses,
                                   engagement_hospital_id, engagement_hospital_name)
       VALUES ($1,'2031-02-01','pending','{"hb":10}','{}',$2,'Virtual')`,
      [pid, VIRTUAL_HOSPITAL_ID]
    );
    await admin.query(
      `INSERT INTO chat_threads (id, patient_id, thread_type) VALUES ($1,$2,'patient_care_team')`,
      [thread, pid]
    );
    await admin.query(
      `INSERT INTO chat_messages (thread_id, sender_user_id, sender_role, body) VALUES ($1,$2,'patient','hi')`,
      [thread, p.id]
    );
    await admin.query(
      `INSERT INTO milestones (patient_id, type, title, due_date, source)
       VALUES ($1,'follow_up','m','2031-03-01','system')`,
      [pid]
    );
    await admin.query(
      `INSERT INTO attachments (follow_up_row_id, object_key, original_filename, mime_type, uploaded_by)
       SELECT id, $2, 'a.pdf', 'application/pdf', $3 FROM follow_up_rows WHERE patient_id = $1`,
      [pid, `onb/${run}/a.pdf`, p.id]
    );
  });
  const reads = (c: Ctx, pid: string) =>
    Promise.all([
      count(c, 'follow_up_rows', 'patient_id = $1', pid),
      count(c, 'chat_threads', 'patient_id = $1', pid),
      count(c, 'chat_messages', 'thread_id = $1', thread),
      count(c, 'milestones', 'patient_id = $1', pid),
      count(
        c,
        'attachments',
        'follow_up_row_id IN (SELECT id FROM follow_up_rows WHERE patient_id = $1)',
        pid
      ),
    ]);
  it('reads and writes zero PHI rows while pending, and can read their own chart', async () => {
    const pid = p.patientId as string;
    expect(await reads(ctxPatient(p), pid)).toEqual([0, 0, 0, 0, 0]);
    expect(await count(ctxPatient(p), 'patients', 'id = $1', pid)).toBe(1);
    const inserts: [string, unknown[]][] = [
      [
        `INSERT INTO follow_up_rows (patient_id, pp_date, status, lab_values, patient_reported_doses,
                                     engagement_hospital_id, engagement_hospital_name)
         VALUES ($1,'2031-04-01','draft','{"hb":9}','{}','${VIRTUAL_HOSPITAL_ID}','Virtual')`,
        [pid],
      ],
      [
        `INSERT INTO chat_threads (patient_id, thread_type) VALUES ($1,'doctor_internal_consult')`,
        [pid],
      ],
      [
        `INSERT INTO chat_messages (thread_id, sender_user_id, sender_role, body) VALUES ($1,$2,'patient','x')`,
        [thread, p.id],
      ],
    ];
    for (const [sql, params] of inserts) {
      await expect(asApp(ctxPatient(p), sql, params)).rejects.toMatchObject({ code: '42501' });
    }
  });
  it('cannot call search, connect or care_team_user_ids while pending', async () => {
    const pid = p.patientId as string;
    await expect(
      asApp(ctxPatient(p), 'SELECT * FROM patient_search_doctors($1)', [tag])
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      asApp(ctxPatient(p), 'SELECT patient_connect_doctor($1)', [randomUUID()])
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      asApp(ctxPatient(p), 'SELECT * FROM care_team_user_ids($1)', [pid])
    ).rejects.toMatchObject({ code: '42501' });
  });
  it('can edit header fields and procedure_hospital_id but never primary_doctor_id while pending', async () => {
    const pid = p.patientId as string;
    await asApp(
      ctxPatient(p),
      `UPDATE patients SET name = $2, date_of_operation = '2031-01-05', diagnosis = 'dx', procedure_hospital_id = $3 WHERE id = $1`,
      [pid, `${tag} edited`, hospitalA]
    );
    const [row] = await rows<{ name: string; procedure_hospital_id: string }>(
      admin,
      'SELECT name, procedure_hospital_id FROM patients WHERE id = $1',
      [pid]
    );
    expect(row).toEqual({ name: `${tag} edited`, procedure_hospital_id: hospitalA });
    await expect(
      asApp(ctxPatient(p), 'UPDATE patients SET primary_doctor_id = $2 WHERE id = $1', [
        pid,
        adminUser,
      ])
    ).rejects.toMatchObject({ code: '42501', constraint: 'patients_admin_only_columns' });
  });
  it('rejection needs a non-blank reason, hides PHI as well, and re-apply returns to pending_review', async () => {
    const pid = p.patientId as string;
    for (const bad of [null, '', '   ']) {
      await expect(review(p.id, 'reject', bad)).rejects.toMatchObject({ code: '22023' });
    }
    expect(await statusOf(p.id)).toBe('pending_review');
    await review(p.id, 'reject', 'incomplete details');
    expect(await statusOf(p.id)).toBe('rejected');
    expect(await reads(ctxPatient(p), pid)).toEqual([0, 0, 0, 0, 0]);
    const [mine] = await asAppRows<{ status: string; rejection_reason: string }>(
      ctxPatient(p),
      'SELECT * FROM onboarding_my_status()'
    );
    expect(mine).toMatchObject({ status: 'rejected', rejection_reason: 'incomplete details' });
    // header fields stay editable after a rejection
    await asApp(ctxPatient(p), 'UPDATE patients SET diagnosis = $2 WHERE id = $1', [pid, 'fixed']);
    await asApp(ctxPatient(p), 'SELECT onboarding_reapply()');
    expect(await statusOf(p.id)).toBe('pending_review');
    await expect(asApp(ctxPatient(p), 'SELECT onboarding_reapply()')).rejects.toMatchObject({
      code: '42501',
    });
    expect((await history(p.id)).map((h) => [h.from_status, h.to_status, h.reason])).toEqual([
      [null, 'pending_review', 'signup'],
      ['pending_review', 'rejected', 'incomplete details'],
      ['rejected', 'pending_review', 'reapplied'],
    ]);
  });
  it('after approval the data is visible, the header edit fails with 42501, and admin can still edit', async () => {
    const pid = p.patientId as string;
    await review(p.id, 'approve', null);
    expect(await statusOf(p.id)).toBe('active');
    expect(await reads(ctxPatient(p), pid)).toEqual([1, 1, 1, 1, 1]);
    await expect(
      asApp(ctxPatient(p), 'UPDATE patients SET name = $2 WHERE id = $1', [pid, 'later'])
    ).rejects.toMatchObject({ code: '42501', constraint: 'patients_admin_only_columns' });
    await expect(
      asApp(ctxPatient(p), 'UPDATE patients SET procedure_hospital_id = NULL WHERE id = $1', [pid])
    ).rejects.toMatchObject({ code: '42501', constraint: 'patients_admin_only_columns' });
    await asApp(ctxAdmin(), 'UPDATE patients SET name = $2 WHERE id = $1', [
      pid,
      `${tag} by admin`,
    ]);
    // the same insert that failed while pending now succeeds
    await asApp(
      ctxPatient(p),
      `INSERT INTO follow_up_rows (patient_id, pp_date, status, lab_values, patient_reported_doses,
                                   engagement_hospital_id, engagement_hospital_name)
       VALUES ($1,'2031-04-01','draft','{"hb":9}','{}',$2,'Virtual')`,
      [pid, VIRTUAL_HOSPITAL_ID]
    );
    expect((await history(p.id)).at(-1)).toMatchObject({
      from_status: 'pending_review',
      to_status: 'active',
    });
  });
});

describe('RLS activity gate: disabled and pending_verification patient and caregiver', () => {
  it.each(['disabled', 'pending_verification'])(
    'a %s patient or caregiver reads and writes nothing on patients and PHI tables',
    async (st) => {
      const p = await seedActivePatient(`${tag} ${st}`);
      const pid = p.patientId as string;
      const cg = randomUUID();
      createdUsers.push(cg);
      await admin.query(
        `INSERT INTO users (id, role, display_name, email, status, linked_patient_id)
         VALUES ($1,'caregiver',$2,$3,'active',$4)`,
        [cg, `${tag} cg`, `${cg}@onb-it.invalid`, pid]
      );
      const thread = randomUUID();
      await admin.query(
        `INSERT INTO follow_up_rows (patient_id, pp_date, status, lab_values, patient_reported_doses,
                                     engagement_hospital_id, engagement_hospital_name)
         VALUES ($1,'2032-02-01','pending','{"hb":10}','{}',$2,'Virtual')`,
        [pid, VIRTUAL_HOSPITAL_ID]
      );
      await admin.query(
        `INSERT INTO chat_threads (id, patient_id, thread_type) VALUES ($1,$2,'patient_care_team')`,
        [thread, pid]
      );
      const ctxs: Ctx[] = [ctxPatient(p), { userId: cg, role: 'caregiver', patientId: pid }];
      // Active: both see their data (guards against a vacuous test).
      for (const c of ctxs) {
        expect(await count(c, 'patients', 'id = $1', pid)).toBe(1);
        expect(await count(c, 'follow_up_rows', 'patient_id = $1', pid)).toBe(1);
      }
      await admin.query(`UPDATE users SET status = $2 WHERE id = ANY($1)`, [[p.id, cg], st]);
      for (const c of ctxs) {
        expect(await count(c, 'patients', 'id = $1', pid)).toBe(0);
        expect(await count(c, 'follow_up_rows', 'patient_id = $1', pid)).toBe(0);
        expect(await count(c, 'chat_threads', 'patient_id = $1', pid)).toBe(0);
        const upd = await asApp(c, `UPDATE patients SET diagnosis = 'x' WHERE id = $1`, [pid]);
        expect(upd.rowCount).toBe(0);
        await expect(
          asApp(
            c,
            `INSERT INTO follow_up_rows (patient_id, pp_date, status, lab_values, patient_reported_doses,
                                         engagement_hospital_id, engagement_hospital_name)
             VALUES ($1,'2032-04-01','draft','{"hb":9}','{}','${VIRTUAL_HOSPITAL_ID}','Virtual')`,
            [pid]
          )
        ).rejects.toMatchObject({ code: '42501' });
      }
      // The row itself is untouched.
      const [row] = await rows<{ diagnosis: string | null }>(
        admin,
        'SELECT diagnosis FROM patients WHERE id = $1',
        [pid]
      );
      expect(row.diagnosis).not.toBe('x');
    }
  );
});

describe('RLS activity gate: pending doctor', () => {
  it('sees zero patients even with an assignment row; sees them once approved', async () => {
    const target = await seedActivePatient(`${tag} target`);
    const d = await signup('doctor', `${tag} pending doc`);
    await admin.query(
      `INSERT INTO doctor_patient_assignments (doctor_id, patient_id, assigned_by) VALUES ($1,$2,$3)`,
      [d.id, target.patientId, adminUser]
    );
    expect(await count(ctxDoctor(d), 'patients', 'id = $1', target.patientId)).toBe(0);
    await expect(review(d.id, 'approve', null)).rejects.toMatchObject({ code: '22023' }); // no profile yet
    await asApp(ctxDoctor(d), 'SELECT doctor_submit_profile($1,$2,$3)', [
      `${tag} Pending Doc`,
      hospitalA,
      'Surgeon',
    ]);
    expect(await count(ctxDoctor(d), 'patients', 'id = $1', target.patientId)).toBe(0);
    await review(d.id, 'approve', null);
    expect(await count(ctxDoctor(d), 'patients', 'id = $1', target.patientId)).toBe(1);
    const aff = await rows<{ status: string; is_primary: boolean }>(
      admin,
      'SELECT status, is_primary FROM hospital_doctor_affiliations WHERE doctor_id = $1',
      [d.id]
    );
    expect(aff).toEqual([{ status: 'active', is_primary: true }]);
  });
});

describe('V32 doctor profile and onboarding helpers', () => {
  it('doctor_submit_profile: only a pending/rejected doctor, active hospital, replaces the inactive affiliation', async () => {
    const d = await signup('doctor', `${tag} prof`);
    await expect(
      asApp(ctxDoctor(d), 'SELECT doctor_submit_profile($1,$2,$3)', ['n', hospitalOff, null])
    ).rejects.toMatchObject({ code: '22023' });
    await expect(
      asApp(ctxDoctor(d), 'SELECT doctor_submit_profile($1,$2,$3)', ['  ', hospitalA, null])
    ).rejects.toMatchObject({ code: '22023' });
    await asApp(ctxDoctor(d), 'SELECT doctor_submit_profile($1,$2,$3)', [
      `${tag} Prof A`,
      hospitalA,
      'x',
    ]);
    await asApp(ctxDoctor(d), 'SELECT doctor_submit_profile($1,$2,$3)', [
      `${tag} Prof B`,
      hospitalA,
      null,
    ]);
    const aff = await rows(
      admin,
      'SELECT status, role_at_hospital FROM hospital_doctor_affiliations WHERE doctor_id = $1',
      [d.id]
    );
    expect(aff).toEqual([{ status: 'inactive', role_at_hospital: null }]);
    const [u] = await rows<{ display_name: string }>(
      admin,
      'SELECT display_name FROM users WHERE id = $1',
      [d.id]
    );
    expect(u.display_name).toBe(`${tag} Prof B`);
    const active = await seedActiveDoctor(`${tag} already active`, hospitalA);
    await expect(
      asApp(ctxDoctor(active), 'SELECT doctor_submit_profile($1,$2,$3)', ['n', hospitalA, null])
    ).rejects.toMatchObject({ code: '42501' });
  });
  it('onboarding_list_hospitals returns only active hospitals as (id, hospital_name)', async () => {
    const d = await signup('doctor', `${tag} hosp`);
    const list = await asAppRows<Record<string, unknown>>(
      ctxDoctor(d),
      'SELECT * FROM onboarding_list_hospitals()'
    );
    expect(Object.keys(list[0]).sort()).toEqual(['hospital_name', 'id']);
    const ids = list.map((h) => h.id);
    expect(ids).toContain(hospitalA);
    expect(ids).not.toContain(hospitalOff);
  });
});

describe('V32 admin queue and review authorization', () => {
  it('non-admins get 42501 from admin_list_review_queue and admin_review_user', async () => {
    const pat = await seedActivePatient(`${tag} qa`);
    const doc = await seedActiveDoctor(`${tag} qd`, hospitalA);
    const target = await signup('patient', `${tag} qt`);
    for (const c of [ctxPatient(pat), ctxDoctor(doc)]) {
      await expect(asApp(c, 'SELECT * FROM admin_list_review_queue()')).rejects.toMatchObject({
        code: '42501',
      });
      await expect(
        asApp(c, 'SELECT admin_review_user($1,$2,$3)', [target.id, 'approve', null])
      ).rejects.toMatchObject({ code: '42501' });
    }
    expect(await statusOf(target.id)).toBe('pending_review');
  });
  it('queue lists pending users with chart/affiliation fields and flags soft duplicates', async () => {
    const a = await signup('patient', `${tag} dupa`);
    const b = await signup('patient', `${tag} dupb`);
    for (const s of [a, b]) {
      await asApp(
        ctxPatient(s),
        `UPDATE patients SET name = $2, date_of_operation = '2031-05-05' WHERE id = $1`,
        [s.patientId, `${tag} Same Name`]
      );
    }
    const queue = await asAppRows<{
      user_id: string;
      possible_duplicate: boolean;
      patient_name: string;
      role: string;
    }>(ctxAdmin(), 'SELECT * FROM admin_list_review_queue($1)', ['pending_review']);
    for (const s of [a, b]) {
      expect(queue.find((q) => q.user_id === s.id)).toMatchObject({
        possible_duplicate: true,
        patient_name: `${tag} Same Name`,
        role: 'patient',
      });
    }
    await expect(
      asApp(ctxAdmin(), 'SELECT * FROM admin_list_review_queue($1)', ['active'])
    ).rejects.toMatchObject({ code: '22023' });
    await review(a.id, 'reject', 'duplicate chart');
    const rejected = await asAppRows<{ user_id: string; last_reason: string }>(
      ctxAdmin(),
      'SELECT * FROM admin_list_review_queue($1)',
      ['rejected']
    );
    expect(rejected.find((q) => q.user_id === a.id)?.last_reason).toBe('duplicate chart');
    await expect(review(a.id, 'approve', null)).rejects.toMatchObject({ code: '55000' });
    await expect(review(randomUUID(), 'approve', null)).rejects.toMatchObject({ code: 'P0002' });
    await expect(review(b.id, 'maybe', null)).rejects.toMatchObject({ code: '22023' });
  });
});

describe('user_status_history is append-only', () => {
  it('UPDATE/DELETE/TRUNCATE fail for the app role and for the superuser', async () => {
    const p = await signup('patient', `${tag} hist`);
    const id = p.id;
    const app42501 = { code: '42501' };
    await expect(
      asApp(ctxAdmin(), 'UPDATE user_status_history SET reason = $1 WHERE user_id = $2', ['x', id])
    ).rejects.toMatchObject(app42501);
    await expect(
      asApp(ctxAdmin(), 'DELETE FROM user_status_history WHERE user_id = $1', [id])
    ).rejects.toMatchObject(app42501);
    await expect(
      asApp(ctxAdmin(), 'SELECT count(*) FROM user_status_history')
    ).rejects.toMatchObject(app42501);
    const trig = { code: '42501', constraint: 'user_status_history_append_only' };
    await expect(
      admin.query('UPDATE user_status_history SET reason = $1 WHERE user_id = $2', ['x', id])
    ).rejects.toMatchObject(trig);
    await expect(
      admin.query('DELETE FROM user_status_history WHERE user_id = $1', [id])
    ).rejects.toMatchObject(trig);
    await expect(admin.query('TRUNCATE user_status_history')).rejects.toMatchObject(trig);
    expect((await history(id)).length).toBe(1);
  });
  it('a rejected status needs a reason even for a direct superuser update (CHECK)', async () => {
    const p = await signup('patient', `${tag} chk`);
    await expect(
      admin.query(`UPDATE users SET status = 'rejected' WHERE id = $1`, [p.id])
    ).rejects.toMatchObject({
      code: '23514',
    });
    expect(await statusOf(p.id)).toBe('pending_review');
  });
});

describe('patient_search_doctors and patient_connect_doctor', () => {
  let patient: Signed;
  let patient2: Signed;
  let docA: Signed;
  beforeAll(async () => {
    patient = await seedActivePatient(`${tag} P1`);
    patient2 = await seedActivePatient(`${tag} P2`);
    docA = await seedActiveDoctor(`${tag} Alpha Doc`, hospitalA);
    await seedActiveDoctor(`${tag} Inactive Aff`, hospitalA, 'inactive');
    await seedActiveDoctor(`${tag} No Aff`, null);
    const offHosp = await seedActiveDoctor(`${tag} Off Hospital`, hospitalOff);
    const disabled = await seedActiveDoctor(`${tag} Disabled`, hospitalA);
    await admin.query(`UPDATE users SET status = 'disabled' WHERE id = $1`, [disabled.id]);
    void offHosp;
    await signup('doctor', `${tag} Pending`);
  });
  it('returns only active doctors with an active affiliation and only the four minimal columns', async () => {
    const found = await asAppRows<Record<string, unknown>>(
      ctxPatient(patient),
      'SELECT * FROM patient_search_doctors($1)',
      [`${tag} Alpha`]
    );
    expect(found).toHaveLength(1);
    expect(found[0]).toEqual({
      doctor_id: docA.id,
      display_name: `${tag} Alpha Doc`,
      hospital_id: hospitalA,
      hospital_name: `Onb Hospital A ${run}`,
    });
  });
  it('honours the 2-char minimum, escapes LIKE wildcards, and refuses non-patients', async () => {
    await expect(
      asApp(ctxPatient(patient), 'SELECT * FROM patient_search_doctors($1)', ['a'])
    ).rejects.toMatchObject({ code: '22023' });
    await expect(
      asApp(ctxPatient(patient), 'SELECT * FROM patient_search_doctors($1)', [' % '])
    ).rejects.toMatchObject({ code: '22023' });
    for (const q of [
      `%${run}`,
      `${tag.slice(0, 3)}%`,
      `${tag.slice(0, 2)}_${tag.slice(3)}`,
      '\\\\',
    ]) {
      const r = await asAppRows(ctxPatient(patient), 'SELECT * FROM patient_search_doctors($1)', [
        q,
      ]);
      expect(r).toHaveLength(0);
    }
    await expect(
      asApp(ctxDoctor(docA), 'SELECT * FROM patient_search_doctors($1)', [tag])
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      asApp(ctxAdmin(), 'SELECT * FROM patient_search_doctors($1)', [tag])
    ).rejects.toMatchObject({ code: '42501' });
  });
  it('connect sets primary_doctor_id and the assignment, restores the role, and a second connect fails', async () => {
    const out = await withRlsTransaction(app, ctxPatient(patient), async (c) => {
      await c.query('SELECT patient_connect_doctor($1)', [docA.id]);
      return (await c.query(`SELECT current_setting('app.current_role') AS r`)).rows[0].r;
    });
    expect(out).toBe('patient');
    const [row] = await rows<{ primary_doctor_id: string }>(
      admin,
      'SELECT primary_doctor_id FROM patients WHERE id = $1',
      [patient.patientId]
    );
    expect(row.primary_doctor_id).toBe(docA.id);
    expect(
      await rows(
        admin,
        'SELECT 1 FROM doctor_patient_assignments WHERE doctor_id = $1 AND patient_id = $2',
        [docA.id, patient.patientId]
      )
    ).toHaveLength(1);
    expect(await count(ctxDoctor(docA), 'patients', 'id = $1', patient.patientId)).toBe(1);
    const team = await asAppRows<{ user_id: string }>(
      ctxPatient(patient),
      'SELECT * FROM care_team_user_ids($1)',
      [patient.patientId]
    );
    expect(team.map((t) => t.user_id).sort()).toEqual([docA.id, patient.id].sort());
    await expect(
      asApp(ctxPatient(patient), 'SELECT patient_connect_doctor($1)', [docA.id])
    ).rejects.toMatchObject({ code: '23505', constraint: 'patient_primary_doctor_set' });
  });
  it('connect refuses inactive-affiliation, hospital-inactive, disabled and non-doctor targets', async () => {
    const inactiveAff = (
      await rows<{ id: string }>(admin, `SELECT id FROM users WHERE display_name = $1`, [
        `${tag} Inactive Aff`,
      ])
    )[0].id;
    const offHospital = (
      await rows<{ id: string }>(admin, `SELECT id FROM users WHERE display_name = $1`, [
        `${tag} Off Hospital`,
      ])
    )[0].id;
    const disabled = (
      await rows<{ id: string }>(admin, `SELECT id FROM users WHERE display_name = $1`, [
        `${tag} Disabled`,
      ])
    )[0].id;
    for (const target of [inactiveAff, offHospital, disabled, adminUser, randomUUID()]) {
      await expect(
        asApp(ctxPatient(patient2), 'SELECT patient_connect_doctor($1)', [target])
      ).rejects.toMatchObject({ code: '22023' });
    }
    expect(
      (
        await rows<{ primary_doctor_id: string | null }>(
          admin,
          'SELECT primary_doctor_id FROM patients WHERE id = $1',
          [patient2.patientId]
        )
      )[0].primary_doctor_id
    ).toBeNull();
  });
});

describe('existing accounts stay active', () => {
  it('admin_create_user output is active and every user has a history row', async () => {
    const id = randomUUID();
    createdUsers.push(id);
    const r = await asApp(
      ctxAdmin(),
      'SELECT * FROM admin_create_user($1,$2::user_role,$3,NULL,$4)',
      [id, 'doctor', `${tag} created`, `+9100${Math.floor(Math.random() * 1e9)}`]
    );
    expect(r.rows[0].status).toBe('active');
    expect((await history(id))[0]).toMatchObject({ from_status: null, to_status: 'active' });
    const [orphans] = await rows<{ n: number }>(
      admin,
      'SELECT count(*)::int AS n FROM users u WHERE NOT EXISTS (SELECT 1 FROM user_status_history h WHERE h.user_id = u.id)'
    );
    expect(orphans.n).toBe(0);
  });
  it('seeded active users keep working through the gate (fixture user sees own chart rows)', async () => {
    const p = await seedActivePatient(`${tag} legacy`);
    expect(await statusOf(p.id)).toBe('active');
    expect(await count(ctxPatient(p), 'patients', 'id = $1', p.patientId)).toBe(1);
  });
});
