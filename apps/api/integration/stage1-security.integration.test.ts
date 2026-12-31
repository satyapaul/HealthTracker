/**
 * Stage 1 security migrations V25-V28 against REAL PostgreSQL, as the
 * least-privilege `postopcare_app` role (subject to RLS). Fixtures are seeded and
 * cleaned with the superuser pool; every id is random so runs never collide.
 *
 *   V25 doctor may amend doctor_prescribed_doses on a reviewed row (nothing else)
 *   V26 patient clinical header fields are admin-only
 *   V27 audit_auth_events is append-only, insertable by any role, readable by admin
 *   V28 admin onboarding SECURITY DEFINER functions refuse non-admins
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertNotPrivileged, withRlsTransaction, type Pool } from '@postopcare/common';
import { handlerWithDeps as doseHandler } from '../functions/dose';
import { makePgDoseDbPort } from '../functions/dose/adapters/pg';
import { handlerWithDeps as patientHandler } from '../functions/patient';
import { makePgPatientDbPort } from '../functions/patient/adapters/pg';
import { VIRTUAL_HOSPITAL_ID, makeAdminPool, makeAppPool, rows } from './db';

const run = randomUUID().slice(0, 8);
const id = {
  adminUser: randomUUID(),
  doctor1: randomUUID(), // assigned to patient A
  doctor2: randomUUID(), // assigned to nobody
  patientUserA: randomUUID(),
  patientA: randomUUID(),
};
const createdUsers: string[] = [];
const rowIds: string[] = [];
const auditSubjects: string[] = [];
const logger = { info: () => {}, warn: () => {}, error: () => {} };
const GUARD = { code: '42501', constraint: 'follow_up_rows_doctor_update_guard' };

type Ctx = { userId: string; role: 'patient' | 'doctor' | 'admin'; patientId: string | null };
const ctxAdmin = (): Ctx => ({ userId: id.adminUser, role: 'admin', patientId: null });
const ctxDoctor1 = (): Ctx => ({ userId: id.doctor1, role: 'doctor', patientId: null });
const ctxDoctor2 = (): Ctx => ({ userId: id.doctor2, role: 'doctor', patientId: null });
const ctxPatientA = (): Ctx => ({
  userId: id.patientUserA,
  role: 'patient',
  patientId: id.patientA,
});

let admin: Pool;
let app: Pool;
let dose: ReturnType<typeof doseHandler>;
let patientApi: ReturnType<typeof patientHandler>;

const asApp = (ctx: Ctx, sql: string, params: unknown[] = []) =>
  withRlsTransaction(app, ctx, (c) => c.query(sql, params));

async function seedRow(
  status: 'pending' | 'reviewed',
  ppDate: string,
  prescribed: Record<string, string> | null = null
): Promise<string> {
  const rowId = randomUUID();
  rowIds.push(rowId);
  await admin.query(
    `INSERT INTO follow_up_rows
       (id, patient_id, pp_date, status, lab_values, patient_reported_doses,
        doctor_prescribed_doses, reviewed_at, reviewed_by,
        engagement_hospital_id, engagement_hospital_name)
     VALUES ($1,$2,$3,$4,'{"hb":10}'::jsonb,'{"neoral_tac":"2/2","pred":"5"}'::jsonb,
             $5::jsonb, $6, $7, $8, 'Virtual')`,
    [
      rowId,
      id.patientA,
      ppDate,
      status,
      prescribed === null ? null : JSON.stringify(prescribed),
      status === 'reviewed' ? new Date('2026-06-01T00:00:00Z') : null,
      status === 'reviewed' ? id.doctor1 : null,
      VIRTUAL_HOSPITAL_ID,
    ]
  );
  return rowId;
}

async function callDose(
  method: string,
  path: string,
  principal: { userId: string; role: string; patientId?: string },
  body?: unknown
) {
  const res = await dose({
    httpMethod: method,
    path,
    headers: {},
    body: body === undefined ? null : JSON.stringify(body),
    requestContext: { authorizer: { lambda: { ...principal } } },
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.statusCode, json: JSON.parse(res.body) as Record<string, any> };
}

beforeAll(async () => {
  admin = makeAdminPool();
  app = makeAppPool();
  await assertNotPrivileged(app);
  dose = doseHandler({
    db: makePgDoseDbPort(app),
    systemCards: { postDoseChanges: async () => {} },
    clock: { now: () => new Date('2026-07-01T10:00:00Z') },
    ids: { uuid: () => randomUUID() },
    logger,
  });
  patientApi = patientHandler({
    db: makePgPatientDbPort(app),
    clock: { now: () => new Date() },
    ids: { uuid: () => randomUUID() },
    logger,
  });
  const users = [id.adminUser, id.doctor1, id.doctor2, id.patientUserA];
  await admin.query(
    `INSERT INTO users (id, role, display_name, email, status) VALUES
       ($1,'admin','S1 Admin',$5,'active'), ($2,'doctor','S1 Doctor 1',$6,'active'),
       ($3,'doctor','S1 Doctor 2',$7,'active'), ($4,'patient','S1 PU A',$8,'active')`,
    [...users, ...users.map((u) => `${run}-${u.slice(0, 8)}@s1-it.invalid`)]
  );
  await admin.query(
    `INSERT INTO patients (id, name, max_id, age_years, sex, diagnosis, primary_doctor_id)
     VALUES ($1,'S1 Patient A',$2,40,'M','dx',$3)`,
    [id.patientA, `S1-A-${run}`, id.doctor1]
  );
  await admin.query(
    `INSERT INTO doctor_patient_assignments (doctor_id, patient_id, assigned_by)
     VALUES ($1,$2,$3)`,
    [id.doctor1, id.patientA, id.adminUser]
  );
});

afterAll(async () => {
  await admin.query('DELETE FROM follow_up_rows WHERE id = ANY($1)', [rowIds]);
  await admin.query('DELETE FROM patients WHERE id = $1', [id.patientA]);
  await admin.query('DELETE FROM audit_auth_events WHERE subject_ref = ANY($1)', [auditSubjects]);
  await admin.query('DELETE FROM users WHERE id = ANY($1)', [
    [id.adminUser, id.doctor1, id.doctor2, id.patientUserA, ...createdUsers],
  ]);
  await app.end();
  await admin.end();
});

describe('V25: prescription amendment', () => {
  it('PUT /followup/rows/{id}/prescription amends the doses and appends dose_changes', async () => {
    const rowId = await seedRow('reviewed', '2031-01-01', { neoral_tac: '3/2', pred: '5' });
    const r = await callDose(
      'PUT',
      `/followup/rows/${rowId}/prescription`,
      {
        userId: id.doctor1,
        role: 'doctor',
      },
      { doctorPrescribedDoses: { neoral_tac: '4/3' }, doseChangeReason: 'recheck' }
    );
    expect(r.status).toBe(200);
    expect(r.json.data.doseChanges).toHaveLength(1);
    const [row] = await rows<{ status: string; doctor_prescribed_doses: Record<string, string> }>(
      admin,
      'SELECT status, doctor_prescribed_doses FROM follow_up_rows WHERE id = $1',
      [rowId]
    );
    expect(row.status).toBe('reviewed');
    expect(row.doctor_prescribed_doses).toEqual({ neoral_tac: '4/3', pred: '5' });
    const changes = await rows<{ old_value: string; new_value: string; changed_by: string }>(
      admin,
      'SELECT old_value, new_value, changed_by FROM dose_changes WHERE follow_up_row_id = $1',
      [rowId]
    );
    expect(changes).toEqual([{ old_value: '3/2', new_value: '4/3', changed_by: id.doctor1 }]);
  });

  it('dose_changes stays append-only for the app role (no UPDATE/DELETE)', async () => {
    const rowId = await seedRow('reviewed', '2031-01-02', { pred: '5' });
    await callDose(
      'PUT',
      `/followup/rows/${rowId}/prescription`,
      { userId: id.doctor1, role: 'doctor' },
      {
        doctorPrescribedDoses: { pred: '6' },
      }
    );
    await expect(
      asApp(ctxAdmin(), 'UPDATE dose_changes SET new_value = $2 WHERE follow_up_row_id = $1', [
        rowId,
        'x',
      ])
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      asApp(ctxAdmin(), 'DELETE FROM dose_changes WHERE follow_up_row_id = $1', [rowId])
    ).rejects.toMatchObject({ code: '42501' });
  });

  const HISTORY = { code: '42501', constraint: 'follow_up_rows_dose_history_required' };
  it('V36: a raw doctor UPDATE of the doses without a dose_changes row fails at commit and changes nothing', async () => {
    const rowId = await seedRow('reviewed', '2031-01-03', { pred: '5' });
    await expect(
      asApp(
        ctxDoctor1(),
        `UPDATE follow_up_rows SET doctor_prescribed_doses = '{"pred":"7"}'::jsonb WHERE id = $1`,
        [rowId]
      )
    ).rejects.toMatchObject(HISTORY);
    const [row] = await rows<{ doctor_prescribed_doses: Record<string, string> }>(
      admin,
      'SELECT doctor_prescribed_doses FROM follow_up_rows WHERE id = $1',
      [rowId]
    );
    expect(row.doctor_prescribed_doses).toEqual({ pred: '5' });
  });
  it('V36: a raw doctor UPDATE with a matching dose_changes row in the same transaction commits', async () => {
    const rowId = await seedRow('reviewed', '2031-01-04', { pred: '5' });
    await withRlsTransaction(app, ctxDoctor1(), async (c) => {
      await c.query(
        `INSERT INTO dose_changes (id, follow_up_row_id, field_name, old_value, new_value, changed_by)
         VALUES ($1,$2,'pred','5','7',$3)`,
        [randomUUID(), rowId, id.doctor1]
      );
      const res = await c.query(
        `UPDATE follow_up_rows SET doctor_prescribed_doses = '{"pred":"7"}'::jsonb WHERE id = $1`,
        [rowId]
      );
      expect(res.rowCount).toBe(1);
    });
  });
  it('V36: a dose_changes row from an EARLIER transaction does not satisfy the check', async () => {
    const rowId = await seedRow('reviewed', '2031-01-05', { pred: '5' });
    await asApp(
      ctxDoctor1(),
      `INSERT INTO dose_changes (id, follow_up_row_id, field_name, old_value, new_value, changed_by)
       VALUES ($1,$2,'pred','5','8',$3)`,
      [randomUUID(), rowId, id.doctor1]
    );
    await expect(
      asApp(
        ctxDoctor1(),
        `UPDATE follow_up_rows SET doctor_prescribed_doses = '{"pred":"8"}'::jsonb WHERE id = $1`,
        [rowId]
      )
    ).rejects.toMatchObject(HISTORY);
  });
  it('V36: a pending -> reviewed UPDATE that prescribes exactly the reported doses needs no history', async () => {
    const rowId = await seedRow('pending', '2031-01-06');
    const res = await asApp(
      ctxDoctor1(),
      `UPDATE follow_up_rows
          SET doctor_prescribed_doses = '{"neoral_tac":"2/2","pred":"5"}'::jsonb,
              status = 'reviewed', reviewed_at = now(), reviewed_by = $2
        WHERE id = $1`,
      [rowId, id.doctor1]
    );
    expect(res.rowCount).toBe(1);
  });
  const stillLocked: [string, string, unknown[]][] = [
    ['lab_values', `lab_values = '{"hb":99}'::jsonb`, []],
    ['patient_reported_doses', `patient_reported_doses = '{"pred":"99"}'::jsonb`, []],
    ['notes', `notes = 'edited'`, []],
    ['weight_kg', 'weight_kg = 1', []],
    ['status back to pending', `status = 'pending'`, []],
    ['reviewed_at', 'reviewed_at = now()', []],
    ['reviewed_by', 'reviewed_by = $2', ['doctor2']],
    [
      'doses together with reviewed_at',
      `doctor_prescribed_doses = '{"pred":"1"}'::jsonb, reviewed_at = now()`,
      [],
    ],
    [
      'doses together with another column',
      `doctor_prescribed_doses = '{"pred":"1"}'::jsonb, notes = 'x'`,
      [],
    ],
  ];
  for (const [i, [name, set, who]] of stillLocked.entries()) {
    it(`raw doctor UPDATE of ${name} on a reviewed row still fails 42501 and changes nothing`, async () => {
      const rowId = await seedRow('reviewed', `2032-01-${String(i + 1).padStart(2, '0')}`, {
        pred: '5',
      });
      const snap = () => rows(admin, 'SELECT * FROM follow_up_rows WHERE id = $1', [rowId]);
      const before = await snap();
      const params = who.length ? [rowId, id.doctor2] : [rowId];
      await expect(
        asApp(ctxDoctor1(), `UPDATE follow_up_rows SET ${set} WHERE id = $1`, params)
      ).rejects.toMatchObject(GUARD);
      expect(await snap()).toEqual(before);
    });
  }

  it('amend: pending row 409, no-op 400, patient 403, unassigned doctor 404', async () => {
    const pending = await seedRow('pending', '2031-02-01');
    const reviewed = await seedRow('reviewed', '2031-02-02', { pred: '5' });
    const doc = { userId: id.doctor1, role: 'doctor' };
    const body = { doctorPrescribedDoses: { pred: '9' } };
    expect(
      (await callDose('PUT', `/followup/rows/${pending}/prescription`, doc, body)).status
    ).toBe(409);
    expect(
      (
        await callDose('PUT', `/followup/rows/${reviewed}/prescription`, doc, {
          doctorPrescribedDoses: { pred: '5' },
        })
      ).status
    ).toBe(400);
    expect(
      (
        await callDose(
          'PUT',
          `/followup/rows/${reviewed}/prescription`,
          { userId: id.patientUserA, role: 'patient', patientId: id.patientA },
          body
        )
      ).status
    ).toBe(403);
    expect(
      (
        await callDose(
          'PUT',
          `/followup/rows/${reviewed}/prescription`,
          { userId: id.doctor2, role: 'doctor' },
          body
        )
      ).status
    ).toBe(404);
  });
});

describe('V26: admin-only patient header fields', () => {
  const FIELDS: [string, string, unknown][] = [
    ['name', 'name = $2', 'Changed'],
    ['max_id', 'max_id = $2', 'S1-CHANGED'],
    ['age_years', 'age_years = $2', 99],
    ['sex', 'sex = $2', 'F'],
    ['date_of_operation', 'date_of_operation = $2', '2020-01-01'],
    ['diagnosis', 'diagnosis = $2', 'changed'],
    ['histopathology', 'histopathology = $2', 'changed'],
    ['anastomosis_type', 'anastomosis_type = $2', 'changed'],
  ];
  for (const [col, set, value] of FIELDS) {
    it(`patient UPDATE of ${col} fails 42501; admin succeeds`, async () => {
      await expect(
        asApp(ctxPatientA(), `UPDATE patients SET ${set} WHERE id = $1`, [id.patientA, value])
      ).rejects.toMatchObject({ code: '42501', constraint: 'patients_admin_only_columns' });
      const ok = await asApp(ctxAdmin(), `UPDATE patients SET ${set} WHERE id = $1`, [
        id.patientA,
        value,
      ]);
      expect(ok.rowCount).toBe(1);
    });
  }

  it('patient keeps contact fields and re-sending an unchanged value is not a change', async () => {
    const res = await asApp(
      ctxPatientA(),
      `UPDATE patients SET phone_number = '+910000000001', reminder_opt_out = true,
              diagnosis = diagnosis WHERE id = $1`,
      [id.patientA]
    );
    expect(res.rowCount).toBe(1);
  });

  it('API: a patient changing an admin-only field gets 403 and nothing is written', async () => {
    const [before] = await rows<{ name: string }>(
      admin,
      'SELECT name FROM patients WHERE id = $1',
      [id.patientA]
    );
    const res = await patientApi({
      httpMethod: 'PATCH',
      path: `/patients/${id.patientA}`,
      headers: {},
      body: JSON.stringify({ name: 'Hijacked' }),
      requestContext: {
        authorizer: {
          lambda: { userId: id.patientUserA, role: 'patient', patientId: id.patientA },
        },
      },
    });
    expect(res.statusCode).toBe(403);
    const [after] = await rows<{ name: string }>(admin, 'SELECT name FROM patients WHERE id = $1', [
      id.patientA,
    ]);
    expect(after.name).toBe(before.name);
  });
});

describe('V27: audit_auth_events', () => {
  it('any role context can insert; only an admin can read; no UPDATE/DELETE', async () => {
    const subject = `s1-${run}-${randomUUID().slice(0, 6)}`;
    auditSubjects.push(subject);
    // Pre-login event: no session user at all.
    const ins = await app.query(
      `INSERT INTO audit_auth_events (event_type, subject_ref, detail)
       VALUES ('otp_failed', $1, '{"reason":"expired"}'::jsonb)`,
      [subject]
    );
    expect(ins.rowCount).toBe(1);
    await asApp(
      ctxPatientA(),
      `INSERT INTO audit_auth_events (event_type, user_id, subject_ref) VALUES ('login', $1, $2)`,
      [id.patientUserA, subject]
    );
    const asAdmin = await asApp(
      ctxAdmin(),
      'SELECT * FROM audit_auth_events WHERE subject_ref = $1',
      [subject]
    );
    expect(asAdmin.rows).toHaveLength(2);
    const asPatient = await asApp(
      ctxPatientA(),
      'SELECT * FROM audit_auth_events WHERE subject_ref = $1',
      [subject]
    );
    expect(asPatient.rows).toHaveLength(0);
    await expect(
      asApp(ctxAdmin(), `UPDATE audit_auth_events SET event_type = 'x' WHERE subject_ref = $1`, [
        subject,
      ])
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      asApp(ctxAdmin(), 'DELETE FROM audit_auth_events WHERE subject_ref = $1', [subject])
    ).rejects.toMatchObject({ code: '42501' });
  });
});

describe('V28: admin onboarding functions', () => {
  it('admin creates a doctor (with sms identity), links a patient login and assigns the doctor', async () => {
    const doctorId = randomUUID();
    const patientUserId = randomUUID();
    const doctorPhone = `+91${Math.floor(1e9 + Math.random() * 8e9)}`;
    const patientPhone = `+91${Math.floor(1e9 + Math.random() * 8e9)}`;
    createdUsers.push(doctorId, patientUserId);

    const d = await asApp(
      ctxAdmin(),
      `SELECT * FROM admin_create_user($1, 'doctor', 'S1 New Doctor', $2, $3)`,
      [doctorId, `${run}-newdoc@s1-it.invalid`, doctorPhone]
    );
    expect(d.rows[0]).toMatchObject({ id: doctorId, role: 'doctor', status: 'active' });

    const p = await asApp(
      ctxAdmin(),
      `SELECT * FROM admin_link_patient_user($1, $2, 'S1 Patient A', $3)`,
      [patientUserId, id.patientA, patientPhone]
    );
    expect(p.rows[0]).toMatchObject({
      id: patientUserId,
      role: 'patient',
      linked_patient_id: id.patientA,
      status: 'active',
    });

    await asApp(ctxAdmin(), 'SELECT admin_assign_doctor($1, $2)', [doctorId, id.patientA]);

    const identities = await rows<{ user_id: string; provider: string; provider_subject: string }>(
      admin,
      `SELECT user_id, provider, provider_subject FROM auth_identities WHERE user_id = ANY($1)
        ORDER BY provider_subject`,
      [[doctorId, patientUserId]]
    );
    expect(identities.map((i) => [i.user_id, i.provider, i.provider_subject]).sort()).toEqual(
      [
        [doctorId, 'sms', doctorPhone],
        [patientUserId, 'sms', patientPhone],
      ].sort()
    );
    const assigned = await rows(
      admin,
      'SELECT 1 FROM doctor_patient_assignments WHERE doctor_id = $1 AND patient_id = $2 AND assigned_by = $3',
      [doctorId, id.patientA, id.adminUser]
    );
    expect(assigned).toHaveLength(1);
  });

  it('admin_create_user refuses the patient role (22023)', async () => {
    await expect(
      asApp(
        ctxAdmin(),
        `SELECT * FROM admin_create_user($1, 'patient', 'x', NULL, '+910000000009')`,
        [randomUUID()]
      )
    ).rejects.toMatchObject({ code: '22023' });
  });

  it('admin_assign_doctor refuses a user who is not a doctor (22023)', async () => {
    await expect(
      asApp(ctxAdmin(), 'SELECT admin_assign_doctor($1, $2)', [id.patientUserA, id.patientA])
    ).rejects.toMatchObject({ code: '22023' });
  });

  it('every function refuses a non-admin session with 42501 and writes nothing', async () => {
    const uid = randomUUID();
    const phone = `+91${Math.floor(1e9 + Math.random() * 8e9)}`;
    for (const ctx of [ctxPatientA(), ctxDoctor1(), ctxDoctor2()]) {
      await expect(
        asApp(ctx, `SELECT * FROM admin_create_user($1, 'doctor', 'x', NULL, $2)`, [uid, phone])
      ).rejects.toMatchObject({ code: '42501' });
      await expect(
        asApp(ctx, `SELECT * FROM admin_link_patient_user($1, $2, 'x', $3)`, [
          uid,
          id.patientA,
          phone,
        ])
      ).rejects.toMatchObject({ code: '42501' });
      await expect(
        asApp(ctx, 'SELECT admin_assign_doctor($1, $2)', [id.doctor2, id.patientA])
      ).rejects.toMatchObject({ code: '42501' });
    }
    expect(await rows(admin, 'SELECT 1 FROM users WHERE id = $1', [uid])).toHaveLength(0);
    expect(
      await rows(
        admin,
        'SELECT 1 FROM doctor_patient_assignments WHERE doctor_id = $1 AND patient_id = $2',
        [id.doctor2, id.patientA]
      )
    ).toHaveLength(0);
  });
});
