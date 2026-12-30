/**
 * Hospital (picker / detail / affiliations) domain against REAL PostgreSQL.
 * Drives the actual hospital Lambda handler (`handlerWithDeps`) with the real pg
 * repository, connecting as `postopcare_app` (subject to RLS, including the V14
 * `hda_patient_select` policy). The picker cache is a no-op. Fixtures are
 * seeded/cleaned with the superuser pool; every id is random.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertNotPrivileged, type Pool } from '@postopcare/common';
import { handlerWithDeps } from '../functions/hospital';
import { makePgHospitalDbPort } from '../functions/hospital/adapters/pg';
import { VIRTUAL_HOSPITAL_ID, makeAdminPool, makeAppPool } from './db';

const run = randomUUID().slice(0, 8);
const SYSTEM_USER = '00000000-0000-0000-0000-000000000001';
const id = {
  adminUser: randomUUID(),
  doctor1: randomUUID(), // primary doctor of A; assigned to A
  doctor2: randomUUID(), // primary doctor of B; assigned to B
  doctor3: randomUUID(), // assigned to A but NOT its primary doctor
  patientUserA: randomUUID(),
  patientUserB: randomUUID(),
  patientUserN: randomUUID(),
  patientA: randomUUID(),
  patientB: randomUUID(),
  patientN: randomUUID(), // no primary doctor
  hospFirst: randomUUID(), // doctor1 active; sorts first ("AAA")
  hospMain: randomUUID(), // doctor1 active, primary, role text
  hospInactiveAff: randomUUID(), // doctor1 INACTIVE affiliation
  hospInactive: randomUUID(), // inactive hospital, doctor1 active affiliation
  hospUnaffiliated: randomUUID(),
  hospDoctor2: randomUUID(), // doctor2 only
};
const HOSPITALS: [string, string, string, 'active' | 'inactive'][] = [
  [id.hospFirst, 'AAA Hospital', 'general', 'active'],
  [id.hospMain, 'Main Hospital', 'specialty', 'active'],
  [id.hospInactiveAff, 'Inactive Aff Hospital', 'general', 'active'],
  [id.hospInactive, 'Closed Hospital', 'general', 'inactive'],
  [id.hospUnaffiliated, 'Unaffiliated Hospital', 'general', 'active'],
  [id.hospDoctor2, 'Doctor Two Hospital', 'clinic', 'active'],
];
type Principal = { userId: string; role: string; patientId?: string };
const as = {
  admin: (): Principal => ({ userId: id.adminUser, role: 'admin' }),
  doctor1: (): Principal => ({ userId: id.doctor1, role: 'doctor' }),
  doctor2: (): Principal => ({ userId: id.doctor2, role: 'doctor' }),
  doctor3: (): Principal => ({ userId: id.doctor3, role: 'doctor' }),
  patientA: (): Principal => ({ userId: id.patientUserA, role: 'patient', patientId: id.patientA }),
  caregiverA: (): Principal => ({
    userId: id.patientUserA,
    role: 'caregiver',
    patientId: id.patientA,
  }),
  patientB: (): Principal => ({ userId: id.patientUserB, role: 'patient', patientId: id.patientB }),
  patientN: (): Principal => ({ userId: id.patientUserN, role: 'patient', patientId: id.patientN }),
};
let admin: Pool;
let app: Pool;
let handler: ReturnType<typeof handlerWithDeps>;

async function call(method: string, fullPath: string, principal: Principal) {
  const [path, qs = ''] = fullPath.split('?');
  const res = await handler({
    httpMethod: method,
    path,
    queryStringParameters: Object.fromEntries(new URLSearchParams(qs)),
    headers: {},
    body: null,
    requestContext: { authorizer: { lambda: { ...principal } } },
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const json = JSON.parse(res.body) as Record<string, any>;
  return { status: res.statusCode, json };
}
const picker = (principal: Principal, qs: string) => call('GET', `/hospitals?${qs}`, principal);
const names = (r: { json: { data: { hospitals: { hospitalName: string }[] } } }): string[] =>
  r.json.data.hospitals.map((h) => h.hospitalName);

beforeAll(async () => {
  admin = makeAdminPool();
  app = makeAppPool();
  await assertNotPrivileged(app);
  handler = handlerWithDeps({
    db: makePgHospitalDbPort(app),
    pickerCache: { get: async () => null, set: async () => {} },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    config: { pickerCacheTtlSeconds: 300 },
  });
  const users: [string, string][] = [
    [id.adminUser, 'admin'],
    [id.doctor1, 'doctor'],
    [id.doctor2, 'doctor'],
    [id.doctor3, 'doctor'],
    [id.patientUserA, 'patient'],
    [id.patientUserB, 'patient'],
    [id.patientUserN, 'patient'],
  ];
  for (const [uid, role] of users) {
    await admin.query(
      `INSERT INTO users (id, role, display_name, email, status) VALUES ($1,$2,'HS IT',$3,'active')`,
      [uid, role, `${run}-${uid.slice(0, 8)}@hospital-it.invalid`]
    );
  }
  for (const [hid, name, type, status] of HOSPITALS) {
    await admin.query(
      `INSERT INTO hospitals (id, hospital_code, hospital_name, hospital_type, city, status, created_by)
       VALUES ($1,$2,$3,$4,'Pune',$5,$6)`,
      [hid, `HS-${hid.slice(0, 8)}`, name, type, status, SYSTEM_USER]
    );
  }
  const aff = (
    doctor: string,
    hospital: string,
    status: string,
    primary = false,
    role: string | null = null
  ) =>
    admin.query(
      `INSERT INTO hospital_doctor_affiliations
         (doctor_id, hospital_id, status, is_primary, role_at_hospital, granted_by)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [doctor, hospital, status, primary, role, id.adminUser]
    );
  await aff(id.doctor1, id.hospFirst, 'active');
  await aff(id.doctor1, id.hospMain, 'active', true, 'Consultant');
  await aff(id.doctor1, id.hospInactiveAff, 'inactive');
  await aff(id.doctor1, id.hospInactive, 'active');
  await aff(id.doctor2, id.hospDoctor2, 'active', true, 'Head');
  await admin.query(
    `INSERT INTO patients (id, name, max_id, primary_doctor_id) VALUES
       ($1,'HS Pat A',$4,$7), ($2,'HS Pat B',$5,$8), ($3,'HS Pat N',$6,NULL)`,
    [
      id.patientA,
      id.patientB,
      id.patientN,
      `HS-A-${run}`,
      `HS-B-${run}`,
      `HS-N-${run}`,
      id.doctor1,
      id.doctor2,
    ]
  );
  await admin.query(
    `INSERT INTO doctor_patient_assignments (doctor_id, patient_id, assigned_by) VALUES
       ($1,$4,$6), ($2,$5,$6), ($3,$4,$6)`,
    [id.doctor1, id.doctor2, id.doctor3, id.patientA, id.patientB, id.adminUser]
  );
});

afterAll(async () => {
  await admin.query('DELETE FROM patients WHERE id = ANY($1)', [
    [id.patientA, id.patientB, id.patientN],
  ]);
  await admin.query('DELETE FROM hospital_doctor_affiliations WHERE doctor_id = ANY($1)', [
    [id.doctor1, id.doctor2, id.doctor3],
  ]);
  await admin.query('DELETE FROM hospitals WHERE id = ANY($1)', [HOSPITALS.map((h) => h[0])]);
  await admin.query('DELETE FROM users WHERE id = ANY($1)', [
    [
      id.adminUser,
      id.doctor1,
      id.doctor2,
      id.doctor3,
      id.patientUserA,
      id.patientUserB,
      id.patientUserN,
    ],
  ]);
  await app.end();
  await admin.end();
});

describe('GET /hospitals?scope=affiliated (doctor)', () => {
  it("pins Virtual first, then only the doctor's ACTIVE affiliations at ACTIVE hospitals, by name", async () => {
    const r = await picker(as.doctor1(), 'scope=affiliated');
    expect(r.status).toBe(200);
    const list = r.json.data.hospitals;
    expect(list[0]).toMatchObject({
      id: VIRTUAL_HOSPITAL_ID,
      pinned: true,
      hospitalType: 'virtual',
    });
    expect(names(r).slice(1)).toEqual(['AAA Hospital', 'Main Hospital']);
    expect(list.slice(1).every((h: { pinned: boolean }) => h.pinned === false)).toBe(true);
    // Excluded: inactive affiliation, inactive hospital, unaffiliated, doctor2's.
    const all = JSON.stringify(list);
    for (const h of [id.hospInactiveAff, id.hospInactive, id.hospUnaffiliated, id.hospDoctor2]) {
      expect(all).not.toContain(h);
    }
    expect(list[1]).toMatchObject({
      id: id.hospFirst,
      hospitalCode: `HS-${id.hospFirst.slice(0, 8)}`,
      hospitalType: 'general',
      city: 'Pune',
      logoUrl: null,
      status: 'active',
    });
  });
  it('another doctor sees only their own hospitals; a patient gets 403', async () => {
    const r = await picker(as.doctor2(), 'scope=affiliated');
    expect(names(r).slice(1)).toEqual(['Doctor Two Hospital']);
    expect((await picker(as.patientA(), 'scope=affiliated')).status).toBe(403);
    expect((await picker(as.caregiverA(), 'scope=affiliated')).status).toBe(403);
  });
  it('a doctor with no active affiliations gets Virtual only', async () => {
    const r = await picker(as.doctor3(), 'scope=affiliated');
    expect(names(r)).toHaveLength(1);
    expect(r.json.data.hospitals[0].id).toBe(VIRTUAL_HOSPITAL_ID);
  });
});

describe('GET /hospitals?forPatient=', () => {
  it("a patient/caregiver gets Virtual + the primary doctor's active affiliations (hda_patient_select)", async () => {
    for (const p of [as.patientA(), as.caregiverA()]) {
      const r = await picker(p, `forPatient=${id.patientA}`);
      expect(r.status).toBe(200);
      expect(r.json.data.hospitals[0].id).toBe(VIRTUAL_HOSPITAL_ID);
      expect(names(r).slice(1)).toEqual(['AAA Hospital', 'Main Hospital']);
    }
  });
  it("another patient's id is rejected (403) in both directions", async () => {
    expect((await picker(as.patientB(), `forPatient=${id.patientA}`)).status).toBe(403);
    expect((await picker(as.patientA(), `forPatient=${id.patientB}`)).status).toBe(403);
  });
  it('a patient with no primary doctor gets Virtual only', async () => {
    const r = await picker(as.patientN(), `forPatient=${id.patientN}`);
    expect(r.status).toBe(200);
    expect(r.json.data.hospitals.map((h: { id: string }) => h.id)).toEqual([VIRTUAL_HOSPITAL_ID]);
  });
  it("an unassigned doctor gets 403; the assigned PRIMARY doctor gets the patient's list", async () => {
    expect((await picker(as.doctor2(), `forPatient=${id.patientA}`)).status).toBe(403);
    const r = await picker(as.doctor1(), `forPatient=${id.patientA}`);
    expect(r.status).toBe(200);
    expect(names(r).slice(1)).toEqual(['AAA Hospital', 'Main Hospital']);
  });
  it("an assigned NON-primary doctor gets Virtual + the primary doctor's ACTIVE affiliations (V22 hda_assigned_doctor_select; was Virtual only)", async () => {
    const r = await picker(as.doctor3(), `forPatient=${id.patientA}`);
    expect(r.status).toBe(200);
    expect(r.json.data.hospitals[0].id).toBe(VIRTUAL_HOSPITAL_ID);
    expect(names(r).slice(1)).toEqual(['AAA Hospital', 'Main Hospital']);
  });
  it('an admin may request any patient', async () => {
    const r = await picker(as.admin(), `forPatient=${id.patientA}`);
    expect(r.status).toBe(200);
    expect(names(r).slice(1)).toEqual(['AAA Hospital', 'Main Hospital']);
  });
});

describe('V22 hda_assigned_doctor_select (raw postopcare_app sessions)', () => {
  async function asDoctor<T>(userId: string, sql: string, params: unknown[]): Promise<T[]> {
    const c = await app.connect();
    try {
      await c.query('BEGIN');
      await c.query(
        `SELECT set_config('app.current_user_id',$1,true), set_config('app.current_role','doctor',true), set_config('app.current_patient_id','',true)`,
        [userId]
      );
      const { rows } = await c.query(sql, params);
      await c.query('ROLLBACK');
      return rows as T[];
    } finally {
      c.release();
    }
  }
  const sel = 'SELECT hospital_id, status FROM hospital_doctor_affiliations WHERE doctor_id = $1';
  it("assigned non-primary doctor sees ONLY the primary doctor's ACTIVE rows (not the inactive one)", async () => {
    const rows = await asDoctor<{ hospital_id: string; status: string }>(id.doctor3, sel, [
      id.doctor1,
    ]);
    expect(rows.every((r) => r.status === 'active')).toBe(true);
    expect(rows.map((r) => r.hospital_id).sort()).toEqual(
      [id.hospFirst, id.hospMain, id.hospInactive].sort()
    );
  });
  it("an unassigned doctor (doctor2) sees none of doctor1's rows, only their own", async () => {
    expect(await asDoctor(id.doctor2, sel, [id.doctor1])).toHaveLength(0);
    expect(await asDoctor(id.doctor2, sel, [id.doctor2])).toHaveLength(1);
  });
  it("an assigned doctor cannot read an unrelated doctor's rows (doctor3 -> doctor2)", async () => {
    expect(await asDoctor(id.doctor3, sel, [id.doctor2])).toHaveLength(0);
  });
  it('the policy is SELECT-only: assigned doctor cannot insert, update or delete', async () => {
    const c = await app.connect();
    try {
      await c.query('BEGIN');
      await c.query(
        `SELECT set_config('app.current_user_id',$1,true), set_config('app.current_role','doctor',true), set_config('app.current_patient_id','',true)`,
        [id.doctor3]
      );
      const upd = await c.query(
        `UPDATE hospital_doctor_affiliations SET status='inactive' WHERE doctor_id = $1`,
        [id.doctor1]
      );
      const del = await c.query('DELETE FROM hospital_doctor_affiliations WHERE doctor_id = $1', [
        id.doctor1,
      ]);
      expect(upd.rowCount).toBe(0);
      expect(del.rowCount).toBe(0);
      await c.query('ROLLBACK');
    } finally {
      c.release();
    }
  });
});
describe('GET /hospitals/{id}', () => {
  it('returns active, inactive and Virtual hospitals to any role; unknown / non-uuid is 404', async () => {
    for (const p of [as.patientA(), as.doctor2(), as.admin()]) {
      const a = await call('GET', `/hospitals/${id.hospMain}`, p);
      expect(a.status).toBe(200);
      expect(a.json.data).toMatchObject({
        id: id.hospMain,
        hospitalName: 'Main Hospital',
        hospitalType: 'specialty',
        status: 'active',
      });
      const i = await call('GET', `/hospitals/${id.hospInactive}`, p);
      expect(i.status).toBe(200);
      expect(i.json.data.status).toBe('inactive');
      expect(
        (await call('GET', `/hospitals/${VIRTUAL_HOSPITAL_ID}`, p)).json.data.hospitalType
      ).toBe('virtual');
      expect((await call('GET', `/hospitals/${randomUUID()}`, p)).status).toBe(404);
      expect((await call('GET', '/hospitals/not-a-uuid', p)).status).toBe(404);
    }
  });
});

describe('GET /doctors/me/affiliations', () => {
  it("returns the doctor's own affiliations only, with role, primary flag and status", async () => {
    const r = await call('GET', '/doctors/me/affiliations', as.doctor1());
    expect(r.status).toBe(200);
    const list = r.json.data.affiliations as {
      hospital: { id: string; hospitalName: string };
      roleAtHospital: string | null;
      isPrimary: boolean;
      status: string;
      affiliationId: string;
    }[];
    expect(list.map((a) => a.hospital.id).sort()).toEqual(
      [id.hospFirst, id.hospMain, id.hospInactiveAff, id.hospInactive].sort()
    );
    expect(list[0]).toMatchObject({ isPrimary: true, roleAtHospital: 'Consultant' }); // primary first
    expect(list[0].hospital.hospitalName).toBe('Main Hospital');
    expect(list.find((a) => a.hospital.id === id.hospInactiveAff)?.status).toBe('inactive');
    expect(list.find((a) => a.hospital.id === id.hospFirst)).toMatchObject({
      isPrimary: false,
      roleAtHospital: null,
      status: 'active',
    });
    expect(list.every((a) => typeof a.affiliationId === 'string')).toBe(true);
    expect(JSON.stringify(list)).not.toContain(id.hospDoctor2);
    const d2 = await call('GET', '/doctors/me/affiliations', as.doctor2());
    expect(
      d2.json.data.affiliations.map((a: { hospital: { id: string } }) => a.hospital.id)
    ).toEqual([id.hospDoctor2]);
  });
  it('a patient, caregiver and admin are forbidden', async () => {
    for (const p of [as.patientA(), as.caregiverA(), as.admin()]) {
      expect((await call('GET', '/doctors/me/affiliations', p)).status).toBe(403);
    }
  });
});

describe('picker search and validation', () => {
  it('search filters name and code case-insensitively', async () => {
    const byName = await picker(as.doctor1(), 'scope=affiliated&search=main');
    expect(names(byName)).toEqual(['Main Hospital']);
    const byCode = await picker(
      as.doctor1(),
      `scope=affiliated&search=${`HS-${id.hospFirst.slice(0, 8)}`.toLowerCase()}`
    );
    expect(names(byCode)).toEqual(['AAA Hospital']);
  });
  it('missing scope and forPatient is a 400', async () => {
    expect((await picker(as.doctor1(), '')).status).toBe(400);
  });
});
