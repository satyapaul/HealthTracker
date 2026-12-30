/**
 * Follow-up domain against REAL PostgreSQL. Drives the actual followup Lambda
 * handler (`handlerWithDeps`) with the real pg repository + the real pg hospital
 * lookup (through `DbHospitalPort`), connecting as `postopcare_app` (subject to
 * RLS). Only S3, the upload-intent cache, the reminder canceller and the system
 * card poster are in-memory (out of scope; the last two are spies that also
 * prove they run AFTER the submit committed). Fixtures are seeded/cleaned with
 * the superuser pool; every id is random so runs never collide.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertNotPrivileged, type Pool } from '@postopcare/common';
import { handlerWithDeps } from '../functions/followup';
import { makePgFollowupDbPort, makePgHospitalLookup } from '../functions/followup/adapters/pg';
import { makePgAuditWriter } from '../functions/auth/adapters/pg-audit';
import { DbHospitalPort } from '../functions/followup/ports/hospital';
import type { DbPort } from '../functions/followup/ports/db';
import type { FollowupDeps } from '../functions/followup/deps';
import {
  FakeS3,
  FakeUploadIntentCache,
  defaultConfig,
} from '../functions/followup/__tests__/fakes';
import { VIRTUAL_HOSPITAL_ID, makeAdminPool, makeAppPool, rows } from './db';

const run = randomUUID().slice(0, 8);
const SUBMIT_TIME = new Date('2026-07-01T10:20:30.000Z');
const id = {
  adminUser: randomUUID(),
  doctor1: randomUUID(), // primary doctor of A, B; assigned to A only
  doctor2: randomUUID(), // assigned to nobody
  patientUserA: randomUUID(),
  patientUserB: randomUUID(),
  patientUserN: randomUUID(),
  patientA: randomUUID(), // primary doctor1
  patientB: randomUUID(), // primary doctor1
  patientN: randomUUID(), // no primary doctor
  hospAffiliated: randomUUID(),
  hospInactiveAffiliation: randomUUID(),
  hospUnaffiliated: randomUUID(),
  hospInactive: randomUUID(),
};
const ALL_HOSPITALS = [
  id.hospAffiliated,
  id.hospInactiveAffiliation,
  id.hospUnaffiliated,
  id.hospInactive,
];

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
  patientB: (): Principal => ({
    userId: id.patientUserB,
    role: 'patient',
    patientId: id.patientB,
  }),
  patientN: (): Principal => ({
    userId: id.patientUserN,
    role: 'patient',
    patientId: id.patientN,
  }),
};

let admin: Pool;
let app: Pool;
let handler: ReturnType<typeof handlerWithDeps>;
let racyHandler: ReturnType<typeof handlerWithDeps>;
const s3 = new FakeS3();
const intents = new FakeUploadIntentCache();
/** What the spies observed in the DB at the moment they were invoked. */
const reminderCalls: { rowId: string; statusSeenByAdmin: string | null }[] = [];
const cardCalls: { rowId: string; hospitalName: string; statusSeenByAdmin: string | null }[] = [];

async function statusOf(rowId: string): Promise<string | null> {
  const [r] = await rows<{ status: string }>(
    admin,
    'SELECT status FROM follow_up_rows WHERE id = $1',
    [rowId]
  );
  return r?.status ?? null;
}

async function callWith(
  h: ReturnType<typeof handlerWithDeps>,
  method: string,
  path: string,
  principal: Principal,
  body?: unknown
) {
  const res = await h({
    httpMethod: method,
    path,
    headers: {},
    body: body === undefined ? null : JSON.stringify(body),
    requestContext: { authorizer: { lambda: { ...principal } } },
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const json = JSON.parse(res.body) as Record<string, any>;
  return { status: res.statusCode, json, raw: res.body };
}
const call = (method: string, path: string, principal: Principal, body?: unknown) =>
  callWith(handler, method, path, principal, body);

/** A full §7.2.1 payload exercising all three JSONB groups + weight + comments. */
const fullBody = (ppDate: string, hospitalId: string = VIRTUAL_HOSPITAL_ID) => ({
  ppDate,
  engagementHospitalId: hospitalId,
  labValues: {
    hb: 10.2,
    tlc: 5.4,
    plt: 180,
    afp: 2.1,
    inr: 1.1,
    ptt: 30,
    bilirubin_total: 0.9,
    bilirubin_direct: 0.3,
    sgot: 45,
    sgpt: 38,
    alk_phos: 210,
    ggt: 32,
    albumin: 3.8,
    na_k: '136/4.2',
    urea: 28,
    creatinine: 0.6,
    hba1c: 5.2,
  },
  drugLevels: { tac_level: 8.12, evo_level: 3.4 },
  patientReportedDoses: { neoral_tac: '2/2', everolimus: '1/0', aza_mpa: '1/1', pred: '5' },
  weightKg: 14.5,
  notes: 'Feeling well',
});

async function seedRow(
  patientId: string,
  ppDate: string,
  status: 'draft' | 'pending',
  labs = '{"hb":10}'
): Promise<string> {
  const rowId = randomUUID();
  await admin.query(
    `INSERT INTO follow_up_rows
       (id, patient_id, pp_date, status, lab_values, engagement_hospital_id, engagement_hospital_name)
     VALUES ($1,$2,$3,$4,$5::jsonb,$6,'Virtual')`,
    [rowId, patientId, ppDate, status, labs, VIRTUAL_HOSPITAL_ID]
  );
  return rowId;
}

beforeAll(async () => {
  admin = makeAdminPool();
  app = makeAppPool();
  await assertNotPrivileged(app);
  const pgDb = makePgFollowupDbPort(app);
  const common = {
    hospital: new DbHospitalPort(makePgHospitalLookup(app)),
    s3,
    uploadIntents: intents,
    audit: makePgAuditWriter(app),
    reminders: {
      cancelPendingForFollowup: async (_p: string, rowId: string) => {
        reminderCalls.push({ rowId, statusSeenByAdmin: await statusOf(rowId) });
        return { milestoneId: null, cancelledCount: 0 };
      },
    },
    systemCards: {
      postFollowUpSubmitted: async (i: {
        followUpRowId: string;
        engagementHospitalName: string;
      }) => {
        cardCalls.push({
          rowId: i.followUpRowId,
          hospitalName: i.engagementHospitalName,
          statusSeenByAdmin: await statusOf(i.followUpRowId),
        });
      },
    },
    clock: { now: () => SUBMIT_TIME },
    ids: { uuid: () => randomUUID() },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    config: { ...defaultConfig },
  };
  const deps: FollowupDeps = { db: pgDb, ...common };
  handler = handlerWithDeps(deps);
  // Same real adapters, but the friendly existsForDate pre-check always says
  // "no", so a duplicate date can only be stopped by the DB UNIQUE constraint.
  const racyDb: DbPort = {
    transaction: (fn) =>
      pgDb.transaction((repo) => {
        repo.existsForDate = async () => false;
        return fn(repo);
      }),
  };
  racyHandler = handlerWithDeps({ ...deps, db: racyDb });

  const email = (u: string) => `${u}@followup-it.invalid`;
  const users = [
    id.adminUser,
    id.doctor1,
    id.doctor2,
    id.patientUserA,
    id.patientUserB,
    id.patientUserN,
  ];
  await admin.query(
    `INSERT INTO users (id, role, display_name, email, status) VALUES
       ($1,'admin','IT Admin',$7,'active'), ($2,'doctor','IT Doctor 1',$8,'active'), ($3,'doctor','IT Doctor 2',$9,'active'),
       ($4,'patient','IT PU A',$10,'active'), ($5,'patient','IT PU B',$11,'active'), ($6,'patient','IT PU N',$12,'active')`,
    [...users, ...users.map(email)]
  );
  await admin.query(
    `INSERT INTO hospitals (id, hospital_code, hospital_name, hospital_type, status, created_by) VALUES
       ($1,$5,'IT Affiliated','general','active','00000000-0000-0000-0000-000000000001'),
       ($2,$6,'IT InactiveAff','general','active','00000000-0000-0000-0000-000000000001'),
       ($3,$7,'IT Unaffiliated','general','active','00000000-0000-0000-0000-000000000001'),
       ($4,$8,'IT Inactive','general','inactive','00000000-0000-0000-0000-000000000001')`,
    [...ALL_HOSPITALS, ...ALL_HOSPITALS.map((_, i) => `ITF${i}-${run}`)]
  );
  // doctor1: active at hospAffiliated, INACTIVE at hospInactiveAffiliation,
  // ACTIVE at hospInactive (the hospital itself is inactive).
  await admin.query(
    `INSERT INTO hospital_doctor_affiliations (doctor_id, hospital_id, status, granted_by) VALUES
       ($1,$2,'active',$5), ($1,$3,'inactive',$5), ($1,$4,'active',$5)`,
    [id.doctor1, id.hospAffiliated, id.hospInactiveAffiliation, id.hospInactive, id.adminUser]
  );
  await admin.query(
    `INSERT INTO patients (id, name, max_id, primary_doctor_id) VALUES
       ($1,'FU Pat A',$4,$7), ($2,'FU Pat B',$5,$7), ($3,'FU Pat N',$6,NULL)`,
    [id.patientA, id.patientB, id.patientN, `FU-A-${run}`, `FU-B-${run}`, `FU-N-${run}`, id.doctor1]
  );
  await admin.query(
    `INSERT INTO doctor_patient_assignments (doctor_id, patient_id, assigned_by) VALUES ($1,$2,$3)`,
    [id.doctor1, id.patientA, id.adminUser]
  );
});

afterAll(async () => {
  // Cascades remove follow_up_rows, attachments and assignments.
  await admin.query('DELETE FROM patients WHERE id = ANY($1)', [
    [id.patientA, id.patientB, id.patientN],
  ]);
  await admin.query('DELETE FROM hospital_doctor_affiliations WHERE doctor_id = $1', [id.doctor1]);
  await admin.query('DELETE FROM hospitals WHERE id = ANY($1)', [ALL_HOSPITALS]);
  await admin.query('DELETE FROM users WHERE id = ANY($1)', [
    [id.adminUser, id.doctor1, id.doctor2, id.patientUserA, id.patientUserB, id.patientUserN],
  ]);
  await app.end();
  await admin.end();
});

describe('draft create persists the full §7.2.1 field catalog', () => {
  it('stores every JSONB group, weight, notes and the hospital snapshot', async () => {
    const r = await call('POST', '/followup/rows', as.patientA(), fullBody('2026-06-01'));
    expect(r.status).toBe(201);
    const d = r.json.data;
    expect(d).toMatchObject({
      patientId: id.patientA,
      ppDate: '2026-06-01',
      status: 'draft',
      weightKg: 14.5,
      notes: 'Feeling well',
      engagementHospitalId: VIRTUAL_HOSPITAL_ID,
      submittedAt: null,
    });
    expect(d.labValues).toMatchObject({ hb: 10.2, na_k: '136/4.2', hba1c: 5.2 });

    const [row] = await rows<Record<string, unknown>>(
      admin,
      `SELECT to_char(pp_date,'YYYY-MM-DD') AS pp_date, status, lab_values, drug_levels,
              patient_reported_doses, weight_kg::float8 AS weight_kg, notes,
              engagement_hospital_id, engagement_hospital_name, submitted_at
         FROM follow_up_rows WHERE id = $1`,
      [d.id]
    );
    const body = fullBody('2026-06-01');
    expect(row).toMatchObject({
      pp_date: '2026-06-01',
      status: 'draft',
      lab_values: body.labValues,
      drug_levels: body.drugLevels,
      patient_reported_doses: body.patientReportedDoses,
      weight_kg: 14.5,
      notes: 'Feeling well',
      engagement_hospital_id: VIRTUAL_HOSPITAL_ID,
      submitted_at: null,
    });
    // The snapshot is the authoritative name from the hospitals table.
    const [h] = await rows<{ hospital_name: string }>(
      admin,
      'SELECT hospital_name FROM hospitals WHERE id = $1',
      [VIRTUAL_HOSPITAL_ID]
    );
    expect(row.engagement_hospital_name).toBe(h.hospital_name);
  });

  it('allows partial entry (one lab value, no weight)', async () => {
    const r = await call('POST', '/followup/rows', as.patientA(), {
      ppDate: '2026-06-02',
      engagementHospitalId: VIRTUAL_HOSPITAL_ID,
      labValues: { hb: 9 },
    });
    expect(r.status).toBe(201);
    expect(r.json.data.weightKg).toBeNull();
    expect(r.json.data.drugLevels).toEqual({});
  });

  it('a draft can be edited (JSONB + weight + hospital + date) and the change persists', async () => {
    const c = await call('POST', '/followup/rows', as.patientA(), fullBody('2026-06-03'));
    const rowId = c.json.data.id;
    const r = await call('PATCH', `/followup/rows/${rowId}`, as.patientA(), {
      labValues: { hb: 12.5 },
      weightKg: 15,
      notes: 'edited',
      ppDate: '2026-06-04',
      engagementHospitalId: id.hospAffiliated,
    });
    expect(r.status).toBe(200);
    const [row] = await rows<Record<string, unknown>>(
      admin,
      `SELECT lab_values, weight_kg::float8 AS weight_kg, notes,
              to_char(pp_date,'YYYY-MM-DD') AS pp_date, engagement_hospital_name
         FROM follow_up_rows WHERE id = $1`,
      [rowId]
    );
    expect(row).toMatchObject({
      lab_values: { hb: 12.5 },
      weight_kg: 15,
      notes: 'edited',
      pp_date: '2026-06-04',
      engagement_hospital_name: 'IT Affiliated',
    });
  });
});

describe('submit: draft -> pending', () => {
  it('transitions to pending, stamps submitted_at, and runs side effects after commit', async () => {
    const c = await call('POST', '/followup/rows', as.patientA(), fullBody('2026-07-01'));
    const rowId = c.json.data.id;
    const r = await call('PUT', `/followup/rows/${rowId}/submit`, as.patientA());
    expect(r.status).toBe(200);
    expect(r.json.data.status).toBe('pending');
    expect(r.json.data.submittedAt).toBe(SUBMIT_TIME.toISOString());
    const [row] = await rows<{ status: string; submitted_at: Date }>(
      admin,
      'SELECT status, submitted_at FROM follow_up_rows WHERE id = $1',
      [rowId]
    );
    expect(row.status).toBe('pending');
    expect(row.submitted_at.toISOString()).toBe(SUBMIT_TIME.toISOString());
    // The reminder cancellation and the system card saw the COMMITTED row.
    expect(reminderCalls.find((x) => x.rowId === rowId)?.statusSeenByAdmin).toBe('pending');
    expect(cardCalls.find((x) => x.rowId === rowId)).toMatchObject({
      hospitalName: r.json.data.engagementHospitalName,
      statusSeenByAdmin: 'pending',
    });
  });

  it('a second submit is rejected (409) and does not change the row', async () => {
    const rowId = await seedRow(id.patientA, '2026-07-02', 'pending');
    const r = await call('PUT', `/followup/rows/${rowId}/submit`, as.patientA());
    expect(r.status).toBe(409);
    expect(await statusOf(rowId)).toBe('pending');
  });

  it('submit with no lab values is a 400 and the row stays a draft', async () => {
    const rowId = await seedRow(id.patientA, '2026-07-03', 'draft', '{}');
    const r = await call('PUT', `/followup/rows/${rowId}/submit`, as.patientA());
    expect(r.status).toBe(400);
    expect(await statusOf(rowId)).toBe('draft');
  });

  it('a malformed row id is a 404, not a 500', async () => {
    const r = await call('PUT', '/followup/rows/not-a-uuid/submit', as.patientA());
    expect(r.status).toBe(404);
    const g = await call('GET', '/followup/rows/not-a-uuid', as.patientA());
    expect(g.status).toBe(404);
  });
});

describe('engagement hospital rules (real hospitals + affiliations under RLS)', () => {
  const create = (ppDate: string, principal: Principal, body: Record<string, unknown>) =>
    call('POST', '/followup/rows', principal, { ...fullBody(ppDate), ...body });

  it('rejects a submission without engagementHospitalId and writes nothing', async () => {
    const body: Record<string, unknown> = fullBody('2026-08-01');
    delete body.engagementHospitalId;
    const r = await call('POST', '/followup/rows', as.patientA(), body);
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe('VALIDATION_ERROR');
    const [c] = await rows<{ n: string }>(
      admin,
      `SELECT count(*)::text AS n FROM follow_up_rows WHERE patient_id = $1 AND pp_date = '2026-08-01'`,
      [id.patientA]
    );
    expect(c.n).toBe('0');
  });

  it('accepts the Virtual Hospital', async () => {
    const r = await create('2026-08-02', as.patientA(), {});
    expect(r.status).toBe(201);
  });

  it("accepts an active affiliation of the patient's primary doctor", async () => {
    const r = await create('2026-08-03', as.patientA(), {
      engagementHospitalId: id.hospAffiliated,
    });
    expect(r.status).toBe(201);
    expect(r.json.data.engagementHospitalName).toBe('IT Affiliated');
  });

  it.each([
    ['an inactive affiliation', () => id.hospInactiveAffiliation],
    ['a hospital the doctor is not affiliated with', () => id.hospUnaffiliated],
    ['an inactive hospital', () => id.hospInactive],
    ['a nonexistent hospital', () => randomUUID()],
    ['a malformed hospital id', () => 'not-a-uuid'],
  ])('rejects %s with 400', async (_name, hospital) => {
    const r = await create('2026-08-04', as.patientA(), { engagementHospitalId: hospital() });
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe('VALIDATION_ERROR');
  });

  it('rejects a non-Virtual hospital for a patient with no primary doctor, accepts Virtual', async () => {
    const bad = await create('2026-08-05', as.patientN(), {
      engagementHospitalId: id.hospAffiliated,
    });
    expect(bad.status).toBe(400);
    const ok = await create('2026-08-05', as.patientN(), {});
    expect(ok.status).toBe(201);
  });

  it('a patient cannot borrow ANOTHER patient doctor affiliations (RLS-scoped lookup)', async () => {
    // patient N has no primary doctor; even though hospAffiliated is affiliated
    // with doctor1, the lookup must resolve N's own primary doctor (none).
    const r = await create('2026-08-06', as.patientN(), {
      engagementHospitalId: id.hospAffiliated,
    });
    expect(r.status).toBe(400);
  });

  it('editing a draft re-validates the hospital', async () => {
    const c = await create('2026-08-07', as.patientA(), {});
    const bad = await call('PATCH', `/followup/rows/${c.json.data.id}`, as.patientA(), {
      engagementHospitalId: id.hospUnaffiliated,
    });
    expect(bad.status).toBe(400);
  });
});

describe('duplicate (patient_id, pp_date)', () => {
  it('is rejected with 409 by the pre-check', async () => {
    const first = await call('POST', '/followup/rows', as.patientA(), fullBody('2026-09-01'));
    expect(first.status).toBe(201);
    const dup = await call('POST', '/followup/rows', as.patientA(), fullBody('2026-09-01'));
    expect(dup.status).toBe(409);
    expect(dup.json.error.code).toBe('CONFLICT');
  });

  it('is rejected with 409 (not a raw 500) when only the DB constraint can stop it', async () => {
    const first = await callWith(
      racyHandler,
      'POST',
      '/followup/rows',
      as.patientA(),
      fullBody('2026-09-02')
    );
    expect(first.status).toBe(201);
    const dup = await callWith(
      racyHandler,
      'POST',
      '/followup/rows',
      as.patientA(),
      fullBody('2026-09-02')
    );
    expect(dup.status).toBe(409);
    expect(dup.json.error.code).toBe('CONFLICT');
    expect(dup.raw).not.toContain('2026-09-02-');
    expect(dup.raw).not.toContain(id.patientA); // pg detail (Key (...)=(...)) never leaks
  });

  it('two concurrent creates for the same date yield exactly one 201 and one 409', async () => {
    const results = await Promise.all([
      callWith(racyHandler, 'POST', '/followup/rows', as.patientA(), fullBody('2026-09-03')),
      callWith(racyHandler, 'POST', '/followup/rows', as.patientA(), fullBody('2026-09-03')),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
  });

  it('moving a draft onto an existing date is 409, and the same date for ANOTHER patient is fine', async () => {
    const a = await call('POST', '/followup/rows', as.patientA(), fullBody('2026-09-04'));
    const b = await call('POST', '/followup/rows', as.patientA(), fullBody('2026-09-05'));
    const clash = await call('PATCH', `/followup/rows/${b.json.data.id}`, as.patientA(), {
      ppDate: '2026-09-04',
    });
    expect(clash.status).toBe(409);
    expect(a.status).toBe(201);
    const other = await call('POST', '/followup/rows', as.patientB(), fullBody('2026-09-04'));
    expect(other.status).toBe(201);
  });
});

describe('invalid values are 400s, not raw 500s', () => {
  it('an out-of-range calendar date (2026-02-31)', async () => {
    const r = await call('POST', '/followup/rows', as.patientA(), fullBody('2026-02-31'));
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe('VALIDATION_ERROR');
  });

  it('a weight that overflows NUMERIC(5,2)', async () => {
    const r = await call('POST', '/followup/rows', as.patientA(), {
      ...fullBody('2026-10-01'),
      weightKg: 1_000_000,
    });
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe('VALIDATION_ERROR');
  });
});

describe('patient isolation + draft-only edits', () => {
  it('a patient cannot edit a submitted row (404) and the row is unchanged', async () => {
    const rowId = await seedRow(id.patientA, '2026-11-01', 'pending');
    const r = await call('PATCH', `/followup/rows/${rowId}`, as.patientA(), { notes: 'tamper' });
    expect(r.status).toBe(404);
    const [row] = await rows<{ notes: string | null }>(
      admin,
      'SELECT notes FROM follow_up_rows WHERE id = $1',
      [rowId]
    );
    expect(row.notes).toBeNull();
  });

  it("a patient cannot read, edit or submit another patient's row, and their list excludes it", async () => {
    const rowB = await seedRow(id.patientB, '2026-11-02', 'draft');
    expect((await call('GET', `/followup/rows/${rowB}`, as.patientA())).status).toBe(404);
    expect(
      (await call('PATCH', `/followup/rows/${rowB}`, as.patientA(), { notes: 'x' })).status
    ).toBe(404);
    expect((await call('PUT', `/followup/rows/${rowB}/submit`, as.patientA())).status).toBe(404);
    expect(await statusOf(rowB)).toBe('draft');
    const list = await call('GET', '/followup/rows', as.patientA());
    expect(list.status).toBe(200);
    const ids = list.json.data.rows.map((x: { id: string }) => x.id);
    expect(ids).not.toContain(rowB);
    expect(
      list.json.data.rows.every((x: { patientId: string }) => x.patientId === id.patientA)
    ).toBe(true);
  });

  it('the own-rows list is newest pp_date first', async () => {
    const list = await call('GET', '/followup/rows', as.patientA());
    const dates: string[] = list.json.data.rows.map((x: { ppDate: string }) => x.ppDate);
    expect(dates.length).toBeGreaterThan(3);
    expect([...dates].sort().reverse()).toEqual(dates);
  });
});

describe('GET /followup/patients/{id}/rows (doctor/admin chart read)', () => {
  it('an assigned doctor sees that patient rows, newest first', async () => {
    const r = await call('GET', `/followup/patients/${id.patientA}/rows`, as.doctor1());
    expect(r.status).toBe(200);
    const rs = r.json.data.rows as { patientId: string; ppDate: string }[];
    expect(rs.length).toBeGreaterThan(0);
    expect(rs.every((x) => x.patientId === id.patientA)).toBe(true);
    expect(rs.map((x) => x.ppDate)).toEqual([...rs.map((x) => x.ppDate)].sort().reverse());
  });

  it('V21: the assigned doctor never gets DRAFT rows in the chart list; admin does', async () => {
    const draft = await seedRow(id.patientA, '2027-02-01', 'draft');
    const pend = await seedRow(id.patientA, '2027-02-02', 'pending');
    try {
      const d = await call('GET', `/followup/patients/${id.patientA}/rows`, as.doctor1());
      const ids = (d.json.data.rows as { id: string; status: string }[]).map((x) => x.id);
      expect(ids).toContain(pend);
      expect(ids).not.toContain(draft);
      expect((d.json.data.rows as { status: string }[]).every((x) => x.status !== 'draft')).toBe(
        true
      );
      const a = await call('GET', `/followup/patients/${id.patientA}/rows`, as.admin());
      expect((a.json.data.rows as { id: string }[]).map((x) => x.id)).toContain(draft);
      // the patient still sees their own draft
      const p = await call('GET', '/followup/rows', as.patientA());
      expect((p.json.data.rows as { id: string }[]).map((x) => x.id)).toContain(draft);
    } finally {
      await admin.query('DELETE FROM follow_up_rows WHERE id = ANY($1)', [[draft, pend]]);
    }
  });
  it('the same doctor gets [] for a patient they are NOT assigned to', async () => {
    await seedRow(id.patientB, '2026-11-03', 'pending');
    const r = await call('GET', `/followup/patients/${id.patientB}/rows`, as.doctor1());
    expect(r.status).toBe(200);
    expect(r.json.data.rows).toEqual([]);
  });

  it('an unassigned doctor gets []', async () => {
    const r = await call('GET', `/followup/patients/${id.patientA}/rows`, as.doctor2());
    expect(r.status).toBe(200);
    expect(r.json.data.rows).toEqual([]);
  });

  it('an admin sees every row of any patient', async () => {
    const a = await call('GET', `/followup/patients/${id.patientA}/rows`, as.admin());
    const b = await call('GET', `/followup/patients/${id.patientB}/rows`, as.admin());
    expect(a.json.data.rows.length).toBeGreaterThan(0);
    expect(b.json.data.rows.length).toBeGreaterThan(0);
  });

  it('a patient is forbidden (403) and a malformed patient id yields []', async () => {
    expect(
      (await call('GET', `/followup/patients/${id.patientA}/rows`, as.patientA())).status
    ).toBe(403);
    const r = await call('GET', '/followup/patients/not-a-uuid/rows', as.admin());
    expect(r.status).toBe(200);
    expect(r.json.data.rows).toEqual([]);
  });
});

describe('attachments', () => {
  async function presignAndUpload(rowId: string, principal: Principal): Promise<string> {
    const p = await call('POST', `/followup/rows/${rowId}/attachments/presign`, principal, {
      filename: 'labs.pdf',
      mimeType: 'application/pdf',
      fileSizeBytes: 100,
    });
    expect(p.status).toBe(201);
    const objectKey = p.json.data.objectKey as string;
    s3.markUploaded(objectKey);
    return objectKey;
  }

  it('confirm persists a pending attachment that is listed newest first', async () => {
    const rowId = await seedRow(id.patientA, '2026-12-01', 'draft');
    const k1 = await presignAndUpload(rowId, as.patientA());
    const c1 = await call('POST', `/followup/rows/${rowId}/attachments/confirm`, as.patientA(), {
      objectKey: k1,
      filename: 'labs.pdf',
    });
    expect(c1.status).toBe(201);
    expect(c1.json.data.scanStatus).toBe('pending');
    const [db] = await rows<{ scan_status: string; mime_type: string; uploaded_by: string }>(
      admin,
      'SELECT scan_status, mime_type, uploaded_by FROM attachments WHERE object_key = $1',
      [k1]
    );
    expect(db).toMatchObject({
      scan_status: 'pending',
      mime_type: 'application/pdf',
      uploaded_by: id.patientUserA,
    });
    const k2 = await presignAndUpload(rowId, as.patientA());
    await call('POST', `/followup/rows/${rowId}/attachments/confirm`, as.patientA(), {
      objectKey: k2,
      filename: 'labs2.pdf',
    });
    const list = await call('GET', `/followup/rows/${rowId}/attachments`, as.patientA());
    expect(list.status).toBe(200);
    expect(list.json.data.attachments).toHaveLength(2);
    expect(list.json.data.attachments.map((a: { objectKey: string }) => a.objectKey)).toEqual([
      k2,
      k1,
    ]);
  });

  it('a duplicate object key is a 409 (not a raw 500)', async () => {
    const rowId = await seedRow(id.patientA, '2026-12-02', 'draft');
    const key = await presignAndUpload(rowId, as.patientA());
    const ok = await call('POST', `/followup/rows/${rowId}/attachments/confirm`, as.patientA(), {
      objectKey: key,
      filename: 'labs.pdf',
    });
    expect(ok.status).toBe(201);
    // Re-arm the (consumed) intent to force the second INSERT onto the UNIQUE key.
    intents.store.set(key, {
      rowId,
      patientId: id.patientA,
      uploadedBy: id.patientUserA,
      mimeType: 'application/pdf',
      originalFilename: 'labs.pdf',
    });
    const dup = await call('POST', `/followup/rows/${rowId}/attachments/confirm`, as.patientA(), {
      objectKey: key,
      filename: 'labs.pdf',
    });
    expect(dup.status).toBe(409);
    const [c] = await rows<{ n: string }>(
      admin,
      'SELECT count(*)::text AS n FROM attachments WHERE object_key = $1',
      [key]
    );
    expect(c.n).toBe('1');
  });

  it('confirm after the row left draft is a 403 (RLS 42501), not a 500', async () => {
    const rowId = await seedRow(id.patientA, '2026-12-05', 'draft');
    const key = await presignAndUpload(rowId, as.patientA());
    // The row is submitted between presign and confirm; V24 allows attaching to drafts only.
    await admin.query(`UPDATE follow_up_rows SET status = 'pending' WHERE id = $1`, [rowId]);
    const res = await call('POST', `/followup/rows/${rowId}/attachments/confirm`, as.patientA(), {
      objectKey: key,
      filename: 'labs.pdf',
    });
    expect(res.status).toBe(403);
    expect(res.json.error.code).toBe('FORBIDDEN');
    const [c] = await rows<{ n: string }>(
      admin,
      'SELECT count(*)::text AS n FROM attachments WHERE object_key = $1',
      [key]
    );
    expect(c.n).toBe('0');
  });
  it('another patient cannot attach to or list a row they cannot see', async () => {
    const rowId = await seedRow(id.patientA, '2026-12-03', 'draft');
    const noAccess = await call(
      'POST',
      `/followup/rows/${rowId}/attachments/presign`,
      as.patientB(),
      {
        filename: 'labs.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: 100,
      }
    );
    expect(noAccess.status).toBe(404);
    const list = await call('GET', `/followup/rows/${rowId}/attachments`, as.patientB());
    expect(list.status).toBe(404);
  });

  it('an assigned doctor can list attachments; an unassigned doctor gets 404', async () => {
    const rowId = await seedRow(id.patientA, '2026-12-04', 'pending');
    const ok = await call('GET', `/followup/rows/${rowId}/attachments`, as.doctor1());
    expect(ok.status).toBe(200);
    const no = await call('GET', `/followup/rows/${rowId}/attachments`, as.doctor2());
    expect(no.status).toBe(404);
  });
});
describe('lab-report view URL (signed GET)', () => {
  async function seedAttachment(
    rowId: string,
    scanStatus: 'pending' | 'clean' | 'quarantined',
    filename = 'cbc "report".pdf'
  ): Promise<string> {
    const attId = randomUUID();
    await admin.query(
      `INSERT INTO attachments (id, follow_up_row_id, object_key, original_filename, mime_type, scan_status)
       VALUES ($1,$2,$3,$4,'application/pdf',$5)`,
      [
        attId,
        rowId,
        `patients/${id.patientA}/rows/${rowId}/${randomUUID()}.pdf`,
        filename,
        scanStatus,
      ]
    );
    return attId;
  }
  const urlPath = (rowId: string, attId: string) =>
    `/followup/rows/${rowId}/attachments/${attId}/url`;
  async function auditCount(attId: string): Promise<number> {
    const [c] = await rows<{ n: string }>(
      admin,
      `SELECT count(*)::text AS n FROM audit_auth_events
        WHERE event_type = 'LAB_REPORT_VIEW_URL_ISSUED' AND detail->>'attachmentId' = $1`,
      [attId]
    );
    return Number(c.n);
  }
  it('owner patient and assigned doctor get a short-lived URL; each issue is audited without PHI', async () => {
    const rowId = await seedRow(id.patientA, '2027-01-10', 'pending');
    const att = await seedAttachment(rowId, 'clean');
    const p = await call('GET', urlPath(rowId, att), as.patientA());
    expect(p.status).toBe(200);
    expect(p.json.data.url).toContain('get=fake');
    const d = await call('GET', urlPath(rowId, att), as.doctor1());
    expect(d.status).toBe(200);
    const last = s3.gets[s3.gets.length - 1];
    expect(last.contentType).toBe('application/pdf');
    expect(last.filename).not.toMatch(/["\\\r\n]/);
    expect(await auditCount(att)).toBe(2);
    const [ev] = await rows<{ detail: Record<string, unknown>; subject_ref: string | null }>(
      admin,
      `SELECT detail, subject_ref FROM audit_auth_events
        WHERE event_type = 'LAB_REPORT_VIEW_URL_ISSUED' AND detail->>'attachmentId' = $1 LIMIT 1`,
      [att]
    );
    expect(Object.keys(ev.detail).sort()).toEqual(['attachmentId', 'disposition', 'role', 'rowId']);
    expect(JSON.stringify(ev)).not.toMatch(/cbc|report\.pdf/);
  });
  it('another patient, an unassigned doctor and an admin are denied with 403 and no audit', async () => {
    const rowId = await seedRow(id.patientA, '2027-01-11', 'pending');
    const att = await seedAttachment(rowId, 'clean');
    for (const who of [as.patientB(), as.doctor2(), as.admin()]) {
      const r = await call('GET', urlPath(rowId, att), who);
      expect(r.status).toBe(403);
      expect(r.json.error.code).toBe('FORBIDDEN');
    }
    expect(await auditCount(att)).toBe(0);
  });
  it('pending and quarantined files are refused with a clear code (not 500)', async () => {
    const rowId = await seedRow(id.patientA, '2027-01-12', 'pending');
    const pend = await seedAttachment(rowId, 'pending');
    const quar = await seedAttachment(rowId, 'quarantined');
    const a = await call('GET', urlPath(rowId, pend), as.patientA());
    expect(a.status).toBe(409);
    expect(a.json.error.code).toBe('ATTACHMENT_PENDING_SCAN');
    const b = await call('GET', urlPath(rowId, quar), as.doctor1());
    expect(b.status).toBe(403);
    expect(b.json.error.code).toBe('ATTACHMENT_QUARANTINED');
    expect(await auditCount(pend)).toBe(0);
    expect(await auditCount(quar)).toBe(0);
  });
  it('a pending or rejected account is denied even on its own row (account gate)', async () => {
    const rowId = await seedRow(id.patientA, '2027-01-13', 'pending');
    const att = await seedAttachment(rowId, 'clean');
    for (const status of ['pending_review', 'rejected', 'disabled']) {
      const c = await admin.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.status_reason', 'it reason', true)`);
        await c.query('UPDATE users SET status = $2::user_status WHERE id = $1', [
          id.patientUserA,
          status,
        ]);
        await c.query('COMMIT');
      } finally {
        c.release();
      }
      try {
        const r = await call('GET', urlPath(rowId, att), as.patientA());
        expect(r.status).toBe(403);
        expect(r.json.error.code).not.toBe('INTERNAL_ERROR');
      } finally {
        await admin.query(`UPDATE users SET status = 'active' WHERE id = $1`, [id.patientUserA]);
      }
    }
    expect(await auditCount(att)).toBe(0);
  });
  it('an attachment id from another row is not found', async () => {
    const rowId = await seedRow(id.patientA, '2027-01-14', 'pending');
    const other = await seedRow(id.patientA, '2027-01-15', 'pending');
    const att = await seedAttachment(other, 'clean');
    const r = await call('GET', urlPath(rowId, att), as.patientA());
    expect(r.status).toBe(404);
  });
});
describe('V19: patient/caregiver may edit a draft and submit only', () => {
  const GUARD = 'follow_up_rows_patient_update_guard';
  type Snap = Record<string, unknown>;
  let dayCounter = 0;
  const nextDate = () =>
    `2028-${String(1 + Math.floor(dayCounter / 28)).padStart(2, '0')}-${String(1 + (dayCounter++ % 28)).padStart(2, '0')}`;
  const snapshot = async (rowId: string): Promise<Snap> =>
    (
      await rows<Snap>(
        admin,
        `SELECT status, patient_id, doctor_prescribed_doses, reviewed_at, reviewed_by,
                corrected_by, corrected_at, correction_reason, submitted_at, notes
           FROM follow_up_rows WHERE id = $1`,
        [rowId]
      )
    )[0];
  /** Raw UPDATE as `postopcare_app` with a chosen RLS context (bypasses the API). */
  async function rawUpdate(
    role: string,
    patientId: string,
    rowId: string,
    set: string,
    params: unknown[] = []
  ): Promise<{ code?: string; constraint?: string; rowCount?: number }> {
    const c = await app.connect();
    try {
      await c.query('BEGIN');
      await c.query(
        `SELECT set_config('app.current_user_id',$1,true),
                set_config('app.current_role',$2,true),
                set_config('app.current_patient_id',$3,true)`,
        [role === 'admin' ? id.adminUser : id.patientUserA, role, role === 'admin' ? '' : patientId]
      );
      try {
        const r = await c.query(`UPDATE follow_up_rows SET ${set} WHERE id = $1`, [
          rowId,
          ...params,
        ]);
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
  const spoofs: [string, string, unknown[]][] = [
    ['status = reviewed', "status = 'reviewed'", []],
    ['status = reviewed with submitted_at', "status = 'reviewed', submitted_at = now()", []],
    ['status = pending without submitted_at', "status = 'pending'", []],
    ['doctor_prescribed_doses', `doctor_prescribed_doses = '{"neoral_tac":"9/9"}'::jsonb`, []],
    ['reviewed_at', 'reviewed_at = now()', []],
    ['reviewed_by', 'reviewed_by = $2', [id.doctor1]],
    ['corrected_by', 'corrected_by = $2', [id.doctor1]],
    ['corrected_at', 'corrected_at = now()', []],
    ['correction_reason', "correction_reason = 'x'", []],
    ['submitted_at while staying draft', 'submitted_at = now()', []],
    ['patient_id to another patient', 'patient_id = $2', [id.patientB]],
    [
      'pending plus reviewed_by',
      "status = 'pending', submitted_at = now(), reviewed_by = $2",
      [id.doctor1],
    ],
  ];
  for (const role of ['patient', 'caregiver']) {
    for (const [name, set, params] of spoofs) {
      it(`${role}: raw UPDATE of ${name} on own draft is rejected by the DB`, async () => {
        const rowId = await seedRow(id.patientA, nextDate(), 'draft');
        const before = await snapshot(rowId);
        const r = await rawUpdate(role, id.patientA, rowId, set, params);
        expect(r.code).toBe('42501');
        // patient_id -> other patient is stopped by the guard first (BEFORE trigger).
        expect(r.constraint).toBe(GUARD);
        expect(await snapshot(rowId)).toEqual(before);
      });
    }
  }
  it('draft -> draft with an edit is allowed; draft -> reviewed is not', async () => {
    const rowId = await seedRow(id.patientA, nextDate(), 'draft');
    expect(
      (await rawUpdate('patient', id.patientA, rowId, "status = 'draft', notes = 'ok'")).rowCount
    ).toBe(1);
    expect((await rawUpdate('patient', id.patientA, rowId, "status = 'reviewed'")).code).toBe(
      '42501'
    );
  });
  it('patient-entered edits and a raw draft -> pending with submitted_at are allowed', async () => {
    const rowId = await seedRow(id.patientA, nextDate(), 'draft');
    const edit = await rawUpdate(
      'patient',
      id.patientA,
      rowId,
      `notes = 'n', weight_kg = 12.5, lab_values = '{"hb":11}'::jsonb, drug_levels = '{"tac_level":5}'::jsonb,
       patient_reported_doses = '{"pred":"5"}'::jsonb, pp_date = $2::date, engagement_hospital_name = 'Virtual'`,
      [nextDate()]
    );
    expect(edit.rowCount).toBe(1);
    const sub = await rawUpdate(
      'caregiver',
      id.patientA,
      rowId,
      "status = 'pending', submitted_at = now()"
    );
    expect(sub.rowCount).toBe(1);
  });
  it('a pending row is invisible to the patient UPDATE (0 rows), including status spoofs', async () => {
    const rowId = await seedRow(id.patientA, nextDate(), 'pending');
    expect((await rawUpdate('patient', id.patientA, rowId, "status = 'reviewed'")).rowCount).toBe(
      0
    );
    expect(await statusOf(rowId)).toBe('pending');
  });
  it("a patient cannot touch another patient's draft (0 rows)", async () => {
    const rowB = await seedRow(id.patientB, nextDate(), 'draft');
    expect((await rawUpdate('patient', id.patientA, rowB, "notes = 'x'")).rowCount).toBe(0);
  });
  it('admin is not restricted by the patient guard', async () => {
    const rowId = await seedRow(id.patientA, nextDate(), 'draft');
    const r = await rawUpdate(
      'admin',
      id.patientA,
      rowId,
      "status = 'reviewed', reviewed_at = now()"
    );
    expect(r.rowCount).toBe(1);
  });
  it('API: edit then submit still works end to end and stamps submitted_at', async () => {
    const created = await call('POST', '/followup/rows', as.patientA(), fullBody(nextDate()));
    expect(created.status).toBe(201);
    const rowId = created.json.data.id as string;
    expect(
      (await call('PATCH', `/followup/rows/${rowId}`, as.patientA(), { notes: 'v2' })).status
    ).toBe(200);
    const sub = await call('PUT', `/followup/rows/${rowId}/submit`, as.patientA());
    expect(sub.status).toBe(200);
    const snap = await snapshot(rowId);
    expect(snap.status).toBe('pending');
    expect(snap.submitted_at).toEqual(SUBMIT_TIME);
    expect(snap.reviewed_by).toBeNull();
  });
  it('API: status / doctor fields in the PATCH body cannot change the row', async () => {
    const rowId = await seedRow(id.patientA, nextDate(), 'draft');
    const r = await call('PATCH', `/followup/rows/${rowId}`, as.patientA(), {
      notes: 'x',
      status: 'reviewed',
      doctorPrescribedDoses: { neoral_tac: '9/9' },
      reviewedBy: id.doctor1,
    });
    expect(r.status).toBeLessThan(500);
    expect(await statusOf(rowId)).toBe('draft');
    const snap = await snapshot(rowId);
    expect(snap.doctor_prescribed_doses).toBeNull();
    expect(snap.reviewed_by).toBeNull();
  });
});
/** Raw statement as `postopcare_app` with a chosen RLS context, always rolled back. */
async function rawAs(
  role: string,
  userId: string,
  patientId: string,
  sql: string,
  params: unknown[] = []
): Promise<{ code?: string; rowCount?: number }> {
  const c = await app.connect();
  try {
    await c.query('BEGIN');
    await c.query(
      `SELECT set_config('app.current_user_id',$1,true),
              set_config('app.current_role',$2,true),
              set_config('app.current_patient_id',$3,true)`,
      [userId, role, patientId]
    );
    try {
      const r = await c.query(sql, params);
      return { rowCount: r.rowCount ?? 0 };
    } catch (e) {
      return { code: (e as { code?: string }).code };
    } finally {
      await c.query('ROLLBACK');
    }
  } finally {
    c.release();
  }
}
describe('V23: patient/caregiver may INSERT only a clean draft follow-up row', () => {
  let n = 0;
  const date = () =>
    `2029-${String(1 + Math.floor(n / 28)).padStart(2, '0')}-${String(1 + (n++ % 28)).padStart(2, '0')}`;
  const INSERT = (extraCols: string, extraVals: string) =>
    `INSERT INTO follow_up_rows (id, patient_id, pp_date, engagement_hospital_id, engagement_hospital_name${extraCols})
     VALUES (gen_random_uuid(), $1, $2::date, '${VIRTUAL_HOSPITAL_ID}', 'Virtual'${extraVals})`;
  const forgeries: [string, string, string, string?][] = [
    ['status reviewed', ', status', ", 'reviewed'"],
    ['status pending', ', status', ", 'pending'"],
    ['status reviewed with submitted_at', ', status, submitted_at', ", 'reviewed', now()"],
    ['submitted_at on a draft', ', submitted_at', ', now()'],
    ['doctor_prescribed_doses', ', doctor_prescribed_doses', `, '{"neoral_tac":"9/9"}'::jsonb`],
    ['reviewed_at', ', reviewed_at', ', now()'],
    ['reviewed_by', ', reviewed_by', `, '${id.doctor1}'::uuid`],
    ['corrected_by', ', corrected_by', `, '${id.doctor1}'::uuid`],
    ['corrected_at', ', corrected_at', ', now()'],
    ['correction_reason', ', correction_reason', ", 'x'"],
  ];
  for (const role of ['patient', 'caregiver']) {
    for (const [name, cols, vals] of forgeries) {
      it(`${role}: raw INSERT with ${name} is rejected by RLS (42501)`, async () => {
        const r = await rawAs(role, id.patientUserA, id.patientA, INSERT(cols, vals), [
          id.patientA,
          date(),
        ]);
        expect(r.code).toBe('42501');
      });
    }
    it(`${role}: raw INSERT for another patient's id is rejected (42501)`, async () => {
      const r = await rawAs(role, id.patientUserA, id.patientA, INSERT('', ''), [
        id.patientB,
        date(),
      ]);
      expect(r.code).toBe('42501');
    });
    it(`${role}: a clean raw draft INSERT for the own patient is allowed`, async () => {
      const r = await rawAs(role, id.patientUserA, id.patientA, INSERT(', status', ", 'draft'"), [
        id.patientA,
        date(),
      ]);
      expect(r.rowCount).toBe(1);
    });
  }
  it('a doctor session still cannot insert, and admin is unchanged', async () => {
    expect(
      (await rawAs('doctor', id.doctor1, '', INSERT('', ''), [id.patientA, date()])).code
    ).toBe('42501');
    expect(
      (
        await rawAs(
          'admin',
          id.adminUser,
          '',
          INSERT(', status, reviewed_by', ", 'reviewed', $3"),
          [id.patientA, date(), id.doctor1]
        )
      ).rowCount
    ).toBe(1);
  });
  it('the API create still works (201 draft, doctor columns NULL) and stores no forged values', async () => {
    const r = await call('POST', '/followup/rows', as.patientA(), {
      ...fullBody('2029-12-30'),
      status: 'reviewed',
      doctorPrescribedDoses: { neoral_tac: '9/9' },
      reviewedBy: id.doctor1,
    });
    expect(r.status).toBe(201);
    const [row] = await rows<Record<string, unknown>>(
      admin,
      `SELECT status, doctor_prescribed_doses, reviewed_at, reviewed_by, submitted_at
         FROM follow_up_rows WHERE id = $1`,
      [r.json.data.id]
    );
    expect(row).toEqual({
      status: 'draft',
      doctor_prescribed_doses: null,
      reviewed_at: null,
      reviewed_by: null,
      submitted_at: null,
    });
  });
  it('a forged insert through the real pg adapter surfaces as DbPermissionError (-> 403), never a raw error', async () => {
    const port = makePgFollowupDbPort(app);
    const forged = port.transaction(async (repo) => {
      await repo.setSessionContext({
        userId: id.patientUserA,
        role: 'patient',
        patientId: id.patientA,
      });
      // Another patient's id: the only forgery expressible through the typed input.
      return repo.createRow({
        id: randomUUID(),
        patientId: id.patientB,
        ppDate: '2029-11-11',
        labValues: {},
        drugLevels: {},
        patientReportedDoses: {},
        weightKg: null,
        notes: null,
        engagementHospitalId: VIRTUAL_HOSPITAL_ID,
        engagementHospitalName: 'Virtual',
      });
    });
    await expect(forged).rejects.toMatchObject({ name: 'DbPermissionError' });
  });
});
/**
 * AUDIT (fifth pass, fixed in V24 / sixth pass). Each test pins the INSERT
 * behavior of a path other than follow_up_rows: forgeries are rejected with
 * 42501 and legitimate inserts still work. Statements issued through rawAs are
 * rolled back; fixtures are seeded with the superuser pool.
 */
describe('audit: other INSERT paths reachable from a patient/caregiver session', () => {
  const asPatientA = (sql: string, params: unknown[] = []) =>
    rawAs('patient', id.patientUserA, id.patientA, sql, params);
  let threadB: string;
  beforeAll(async () => {
    threadB = randomUUID();
    await admin.query(
      `INSERT INTO chat_threads (id, patient_id, thread_type) VALUES ($1,$2,'patient_care_team')`,
      [threadB, id.patientB]
    );
  });
  const asDoctor1 = (sql: string, params: unknown[] = []) =>
    rawAs('doctor', id.doctor1, '', sql, params);
  const asAdmin = (sql: string, params: unknown[] = []) =>
    rawAs('admin', id.adminUser, '', sql, params);
  const forgedCard = `INSERT INTO chat_messages (thread_id, sender_user_id, sender_role, body)
       VALUES ($1, NULL, 'system', 'forged card')`;
  it('denied: a direct system-card INSERT is rejected for patient, doctor and admin (cm_system_insert dropped, V24)', async () => {
    expect((await asPatientA(forgedCard, [threadB])).code).toBe('42501');
    expect((await asDoctor1(forgedCard, [threadB])).code).toBe('42501');
    expect((await asAdmin(forgedCard, [threadB])).code).toBe('42501');
  });
  it('system cards: chat_post_system_card() works for an admin (trusted) session only', async () => {
    const call = `SELECT chat_post_system_card($1, 'card text', NULL)`;
    expect((await asPatientA(call, [threadB])).code).toBe('42501');
    expect((await asDoctor1(call, [threadB])).code).toBe('42501');
    expect((await asAdmin(call, [threadB])).rowCount).toBe(1);
    // unknown thread and a linked row of another patient are refused
    expect((await asAdmin(call, [randomUUID()])).code).toBe('42501');
    const rowA = await seedRow(id.patientA, '2029-11-01', 'pending');
    expect((await asAdmin(`SELECT chat_post_system_card($1, 'x', $2)`, [threadB, rowA])).code).toBe(
      '42501'
    );
  });
  it('chat_messages: a patient cannot post as another sender_role or hold their own message (V24)', async () => {
    const own = randomUUID();
    await admin.query(
      `INSERT INTO chat_threads (id, patient_id, thread_type) VALUES ($1,$2,'patient_care_team')`,
      [own, id.patientA]
    );
    const ins = (role: string, released: boolean, urgency = 'routine_query') =>
      asPatientA(
        `INSERT INTO chat_messages (thread_id, sender_user_id, sender_role, body, urgency_flag, is_released)
         VALUES ($1, $2, $3, 'x', $4, $5)`,
        [own, id.patientUserA, role, urgency, released]
      );
    expect((await ins('doctor', true)).code).toBe('42501');
    expect((await ins('system', true)).code).toBe('42501');
    expect((await ins('caregiver', true)).code).toBe('42501'); // role is 'patient'
    expect((await ins('patient', false)).code).toBe('42501');
    // legitimate: own role, released; urgency stays patient-chosen
    expect((await ins('patient', true, 'symptom_concern')).rowCount).toBe(1);
  });
  it('chat_messages: a doctor may post only as sender_role doctor (V24)', async () => {
    const threadA = (
      await rows<{ id: string }>(admin, `SELECT id FROM chat_threads WHERE patient_id = $1`, [
        id.patientA,
      ])
    )[0].id; // doctor1 is assigned to patient A
    const ins = (role: string) =>
      asDoctor1(
        `INSERT INTO chat_messages (thread_id, sender_user_id, sender_role, body)
         VALUES ($1, $2, $3, 'x')`,
        [threadA, id.doctor1, role]
      );
    expect((await ins('patient')).code).toBe('42501');
    expect((await ins('system')).code).toBe('42501');
    expect((await ins('doctor')).rowCount).toBe(1);
  });
  it("denied: a patient cannot post as another user, or into another patient's thread as themselves", async () => {
    const own = (
      await rows<{ id: string }>(admin, `SELECT id FROM chat_threads WHERE patient_id = $1`, [
        id.patientA,
      ])
    )[0].id;
    expect(
      (
        await asPatientA(
          `INSERT INTO chat_messages (thread_id, sender_user_id, sender_role, body)
           VALUES ($1, $2, 'patient', 'x')`,
          [own, id.patientUserB]
        )
      ).code
    ).toBe('42501');
    expect(
      (
        await asPatientA(
          `INSERT INTO chat_messages (thread_id, sender_user_id, sender_role, body)
           VALUES ($1, $2, 'patient', 'x')`,
          [threadB, id.patientUserA]
        )
      ).code
    ).toBe('42501');
  });
  it('denied: a patient cannot create a doctor_internal_consult thread or a thread for another patient', async () => {
    expect(
      (
        await asPatientA(
          `INSERT INTO chat_threads (patient_id, thread_type) VALUES ($1,'doctor_internal_consult')`,
          [id.patientA]
        )
      ).code
    ).toBe('42501');
    expect(
      (
        await asPatientA(
          `INSERT INTO chat_threads (patient_id, thread_type) VALUES ($1,'patient_care_team')`,
          [id.patientN]
        )
      ).code
    ).toBe('42501');
  });
  it('notifications: a patient cannot notify another user; own and admin inserts still work (V24)', async () => {
    const ins = (uid: string) =>
      `INSERT INTO notifications (user_id, event_type, payload) VALUES ('${uid}','DOCTOR_RESPONDED','{}'::jsonb)`;
    expect((await asPatientA(ins(id.doctor1))).code).toBe('42501');
    expect((await asPatientA(ins(id.patientUserA))).rowCount).toBe(1);
    expect((await asDoctor1(ins(id.patientUserA))).code).toBe('42501');
    expect((await asAdmin(ins(id.doctor1))).rowCount).toBe(1);
  });
  it('denied: a patient cannot insert milestones or reminder_schedules', async () => {
    expect(
      (
        await asPatientA(
          `INSERT INTO milestones (patient_id, type, title, due_date, source)
           VALUES ($1,'follow_up','x','2030-01-01','doctor')`,
          [id.patientA]
        )
      ).code
    ).toBe('42501');
    const ms = randomUUID();
    await admin.query(
      `INSERT INTO milestones (id, patient_id, type, title, due_date, source)
       VALUES ($1,$2,'follow_up','audit','2030-01-01','system')`,
      [ms, id.patientA]
    );
    expect(
      (
        await asPatientA(
          `INSERT INTO reminder_schedules (milestone_id, reminder_type, offset_days, scheduled_at)
           VALUES ($1,'advance',-1, now())`,
          [ms]
        )
      ).code
    ).toBe('42501');
  });
  it('attachments: uploaded_by is pinned to the caller and uploads need a draft row (V24; scan_status pending per V16)', async () => {
    const draft = await seedRow(id.patientA, '2029-10-10', 'draft');
    const insertAtt = (scan: string, uploadedBy: string | null, row = draft) =>
      asPatientA(
        `INSERT INTO attachments (follow_up_row_id, object_key, original_filename, mime_type, scan_status, uploaded_by)
         VALUES ($1,'k/'||gen_random_uuid(),'a.pdf','application/pdf',$2,$3)`,
        [row, scan, uploadedBy]
      );
    expect((await insertAtt('clean', id.patientUserA)).code).toBe('42501');
    expect((await insertAtt('pending', id.patientUserA)).rowCount).toBe(1);
    expect((await insertAtt('pending', id.doctor1)).code).toBe('42501');
    expect((await insertAtt('pending', null)).code).toBe('42501');
    for (const [i, status] of (['pending', 'reviewed'] as const).entries()) {
      const row = await seedRow(id.patientA, `2029-10-${11 + i}`, status);
      expect((await insertAtt('pending', id.patientUserA, row)).code).toBe('42501');
    }
  });
  it("chat_attachments: only the parent message's sender may attach (V24)", async () => {
    const mine = randomUUID();
    const own = (
      await rows<{ id: string }>(admin, `SELECT id FROM chat_threads WHERE patient_id = $1`, [
        id.patientA,
      ])
    )[0].id;
    await admin.query(
      `INSERT INTO chat_messages (id, thread_id, sender_user_id, sender_role, body)
       VALUES ($1,$2,$3,'patient','m'), ($4,$2,$5,'doctor','d')`,
      [mine, own, id.patientUserA, randomUUID(), id.doctor1]
    );
    const doctorMsg = (
      await rows<{ id: string }>(
        admin,
        `SELECT id FROM chat_messages WHERE thread_id = $1 AND sender_user_id = $2 LIMIT 1`,
        [own, id.doctor1]
      )
    )[0].id;
    const att = (mid: string) =>
      `INSERT INTO chat_attachments (message_id, object_key, mime_type) VALUES ('${mid}','c/'||gen_random_uuid(),'image/png')`;
    expect((await asPatientA(att(doctorMsg))).code).toBe('42501'); // someone else's message
    expect((await asPatientA(att(mine))).rowCount).toBe(1);
    expect((await asDoctor1(att(mine))).code).toBe('42501');
    expect((await asDoctor1(att(doctorMsg))).rowCount).toBe(1);
  });
});
