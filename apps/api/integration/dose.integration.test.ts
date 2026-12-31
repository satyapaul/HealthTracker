/**
 * Dose (doctor review) domain against REAL PostgreSQL. Drives the actual dose
 * Lambda handler (`handlerWithDeps`) with the real pg repository, connecting as
 * `postopcare_app` (subject to RLS). Only the system-card poster is a spy.
 * Fixtures are seeded/cleaned with the superuser pool; every id is random.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertNotPrivileged, withRlsTransaction, type Pool } from '@postopcare/common';
import { handlerWithDeps } from '../functions/dose';
import { makePgDoseDbPort } from '../functions/dose/adapters/pg';
import { handlerWithDeps as followupHandler } from '../functions/followup';
import { makePgFollowupDbPort, makePgHospitalLookup } from '../functions/followup/adapters/pg';
import { DbHospitalPort } from '../functions/followup/ports/hospital';
import {
  FakeS3,
  FakeUploadIntentCache,
  defaultConfig,
} from '../functions/followup/__tests__/fakes';
import type { DbPort, DoseRepository } from '../functions/dose/ports/db';
import type { DoseDeps } from '../functions/dose/deps';
import { VIRTUAL_HOSPITAL_ID, makeAdminPool, makeAppPool, rows } from './db';

const run = randomUUID().slice(0, 8);
const REVIEW_TIME = new Date('2026-07-01T10:20:30.000Z');
const id = {
  adminUser: randomUUID(),
  doctor1: randomUUID(), // assigned to patient A (and C)
  doctor2: randomUUID(), // assigned to nobody
  patientUserA: randomUUID(),
  patientUserB: randomUUID(),
  patientUserC: randomUUID(),
  patientA: randomUUID(), // assigned to doctor1
  patientB: randomUUID(), // unassigned
  patientC: randomUUID(), // assigned to doctor1 (characterization only)
};
type Principal = { userId: string; role: string; patientId?: string };
const as = {
  admin: (): Principal => ({ userId: id.adminUser, role: 'admin' }),
  doctor1: (): Principal => ({ userId: id.doctor1, role: 'doctor' }),
  doctor2: (): Principal => ({ userId: id.doctor2, role: 'doctor' }),
  patientA: (): Principal => ({ userId: id.patientUserA, role: 'patient', patientId: id.patientA }),
  patientB: (): Principal => ({ userId: id.patientUserB, role: 'patient', patientId: id.patientB }),
  caregiverA: (): Principal => ({
    userId: id.patientUserA,
    role: 'caregiver',
    patientId: id.patientA,
  }),
};
let admin: Pool;
let app: Pool;
let pgDb: DbPort;
let handler: ReturnType<typeof handlerWithDeps>;
const cards: { followUpRowId: string; statusSeenByAdmin: string | null }[] = [];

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
const review = (rowId: string, principal: Principal, doses: Record<string, string>) =>
  call('PUT', `/followup/rows/${rowId}/response`, principal, {
    doctorPrescribedDoses: doses,
    additionalTests: [{ code: 'TAC_LEVEL' }],
    clinicalNotes: 'note',
    nextFollowupIntervalDays: 14,
    doseChangeReason: 'adjust',
  });

async function seedRow(
  patientId: string,
  ppDate: string,
  status: 'draft' | 'pending' | 'reviewed',
  doses: Record<string, string> = { neoral_tac: '2/2', everolimus: '1/0', pred: '5' }
): Promise<string> {
  const rowId = randomUUID();
  await admin.query(
    `INSERT INTO follow_up_rows
       (id, patient_id, pp_date, status, lab_values, patient_reported_doses,
        engagement_hospital_id, engagement_hospital_name)
     VALUES ($1,$2,$3,$4,'{"hb":10}'::jsonb,$5::jsonb,$6,'Virtual')`,
    [rowId, patientId, ppDate, status, JSON.stringify(doses), VIRTUAL_HOSPITAL_ID]
  );
  return rowId;
}
const rowState = async (rowId: string) =>
  (
    await rows<{
      status: string;
      reviewed_by: string | null;
      reviewed_at: Date | null;
      doctor_prescribed_doses: Record<string, string> | null;
    }>(
      admin,
      `SELECT status, reviewed_by, reviewed_at, doctor_prescribed_doses
         FROM follow_up_rows WHERE id = $1`,
      [rowId]
    )
  )[0];
const countOf = async (table: 'dose_changes' | 'doctor_responses', rowId: string) =>
  Number(
    (
      await rows<{ n: string }>(
        admin,
        `SELECT count(*)::text AS n FROM ${table} WHERE follow_up_row_id = $1`,
        [rowId]
      )
    )[0].n
  );
async function expectNothingPersisted(rowId: string) {
  expect(await countOf('dose_changes', rowId)).toBe(0);
  expect(await countOf('doctor_responses', rowId)).toBe(0);
  const s = await rowState(rowId);
  expect(s.status).toBe('pending');
  expect(s.reviewed_by).toBeNull();
  expect(s.reviewed_at).toBeNull();
  expect(s.doctor_prescribed_doses).toBeNull();
}
/** Wrap the real repo so selected methods can be overridden per test. */
function withRepoOverride(
  override: (repo: DoseRepository) => void
): ReturnType<typeof handlerWithDeps> {
  const db: DbPort = {
    transaction: (fn) =>
      pgDb.transaction((repo) => {
        override(repo);
        return fn(repo);
      }),
  };
  return handlerWithDeps({ ...baseDeps(), db });
}
function baseDeps(): DoseDeps {
  return {
    db: pgDb,
    systemCards: {
      postDoseChanges: async (i) => {
        const [r] = await rows<{ status: string }>(
          admin,
          'SELECT status FROM follow_up_rows WHERE id = $1',
          [i.followUpRowId]
        );
        cards.push({ followUpRowId: i.followUpRowId, statusSeenByAdmin: r?.status ?? null });
      },
    },
    clock: { now: () => REVIEW_TIME },
    ids: { uuid: () => randomUUID() },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  };
}

beforeAll(async () => {
  admin = makeAdminPool();
  app = makeAppPool(8);
  await assertNotPrivileged(app);
  pgDb = makePgDoseDbPort(app);
  handler = handlerWithDeps(baseDeps());
  const email = (u: string) => `${u}@dose-it.invalid`;
  const users = [
    id.adminUser,
    id.doctor1,
    id.doctor2,
    id.patientUserA,
    id.patientUserB,
    id.patientUserC,
  ];
  await admin.query(
    `INSERT INTO users (id, role, display_name, email, status) VALUES
       ($1,'admin','IT Admin',$7,'active'), ($2,'doctor','IT Doctor 1',$8,'active'), ($3,'doctor','IT Doctor 2',$9,'active'),
       ($4,'patient','IT PU A',$10,'active'), ($5,'patient','IT PU B',$11,'active'), ($6,'patient','IT PU C',$12,'active')`,
    [...users, ...users.map((u) => email(`${run}-${u.slice(0, 8)}`))]
  );
  await admin.query(
    `INSERT INTO patients (id, name, max_id, primary_doctor_id) VALUES
       ($1,'DS Pat A',$4,$7), ($2,'DS Pat B',$5,$7), ($3,'DS Pat C',$6,$7)`,
    [id.patientA, id.patientB, id.patientC, `DS-A-${run}`, `DS-B-${run}`, `DS-C-${run}`, id.doctor1]
  );
  await admin.query(
    `INSERT INTO doctor_patient_assignments (doctor_id, patient_id, assigned_by) VALUES
       ($1,$2,$4), ($1,$3,$4)`,
    [id.doctor1, id.patientA, id.patientC, id.adminUser]
  );
});

afterAll(async () => {
  // Cascades remove follow_up_rows, dose_changes, doctor_responses, assignments.
  await admin.query('DELETE FROM patients WHERE id = ANY($1)', [
    [id.patientA, id.patientB, id.patientC],
  ]);
  await admin.query('DELETE FROM users WHERE id = ANY($1)', [
    [id.adminUser, id.doctor1, id.doctor2, id.patientUserA, id.patientUserB, id.patientUserC],
  ]);
  await app.end();
  await admin.end();
});

describe('assigned doctor reviews a pending row end to end', () => {
  it('persists dose changes, the reviewed row and one response; the patient reads them back', async () => {
    const rowId = await seedRow(id.patientA, '2026-06-01', 'pending');
    const r = await review(rowId, as.doctor1(), {
      neoral_tac: '3/2', // changed 2/2 -> 3/2
      everolimus: '1/0', // unchanged
      aza_mpa: '1/1', // newly prescribed
      pred: '5', // unchanged
    });
    expect(r.status).toBe(200);
    expect(r.json.data.status).toBe('reviewed');

    const changes = await rows<{
      field_name: string;
      old_value: string | null;
      new_value: string;
      changed_by: string;
      changed_at: Date;
      reason: string | null;
    }>(
      admin,
      `SELECT field_name, old_value, new_value, changed_by, changed_at, reason
         FROM dose_changes WHERE follow_up_row_id = $1 ORDER BY field_name`,
      [rowId]
    );
    expect(changes.map((c) => [c.field_name, c.old_value, c.new_value])).toEqual([
      ['aza_mpa', null, '1/1'],
      ['neoral_tac', '2/2', '3/2'],
    ]);
    for (const c of changes) {
      expect(c.changed_by).toBe(id.doctor1);
      expect(c.changed_at.toISOString()).toBe(REVIEW_TIME.toISOString());
      expect(c.reason).toBe('adjust');
    }
    const s = await rowState(rowId);
    expect(s.status).toBe('reviewed');
    expect(s.reviewed_by).toBe(id.doctor1);
    expect(s.reviewed_at?.toISOString()).toBe(REVIEW_TIME.toISOString());
    expect(s.doctor_prescribed_doses).toEqual({
      neoral_tac: '3/2',
      everolimus: '1/0',
      aza_mpa: '1/1',
      pred: '5',
    });
    const resp = await rows<{
      doctor_id: string;
      additional_tests: unknown;
      clinical_notes: string;
      next_followup_interval_days: number;
      sent_at: Date;
    }>(admin, 'SELECT * FROM doctor_responses WHERE follow_up_row_id = $1', [rowId]);
    expect(resp).toHaveLength(1);
    expect(resp[0]).toMatchObject({
      doctor_id: id.doctor1,
      additional_tests: [{ code: 'TAC_LEVEL' }],
      clinical_notes: 'note',
      next_followup_interval_days: 14,
    });
    expect(resp[0].sent_at.toISOString()).toBe(REVIEW_TIME.toISOString());
    // The system card ran after commit.
    expect(cards.find((c) => c.followUpRowId === rowId)?.statusSeenByAdmin).toBe('reviewed');

    // Patient and caregiver read the response + dose-change history.
    for (const p of [as.patientA(), as.caregiverA()]) {
      const g = await call('GET', `/followup/rows/${rowId}/response`, p);
      expect(g.status).toBe(200);
      expect(g.json.data).toMatchObject({
        followUpRowId: rowId,
        doctorId: id.doctor1,
        clinicalNotes: 'note',
        nextFollowupIntervalDays: 14,
      });
      const h = await call('GET', `/followup/rows/${rowId}/dose-changes`, p);
      expect(h.status).toBe(200);
      expect(
        h.json.data.doseChanges.map(
          (c: { fieldName: string; oldValue: string | null; newValue: string }) => [
            c.fieldName,
            c.oldValue,
            c.newValue,
          ]
        )
      ).toEqual([
        ['neoral_tac', '2/2', '3/2'],
        ['aza_mpa', null, '1/1'],
      ]); // DOSE_KEYS order within one review
    }
    // The followup handler shows prescribed doses separate from reported doses.
    const fu = followupHandler({
      db: makePgFollowupDbPort(app),
      hospital: new DbHospitalPort(makePgHospitalLookup(app)),
      s3: new FakeS3(),
      uploadIntents: new FakeUploadIntentCache(),
      audit: { write: async () => {} },
      reminders: {
        cancelPendingForFollowup: async () => ({ milestoneId: null, cancelledCount: 0 }),
      },
      systemCards: { postFollowUpSubmitted: async () => {} },
      clock: { now: () => REVIEW_TIME },
      ids: { uuid: () => randomUUID() },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      config: { ...defaultConfig },
    });
    const row = await callWith(fu as never, 'GET', `/followup/rows/${rowId}`, as.patientA());
    expect(row.status).toBe(200);
    expect(row.json.data.doctorPrescribedDoses).toMatchObject({
      neoral_tac: '3/2',
      aza_mpa: '1/1',
    });
    expect(row.json.data.patientReportedDoses).toEqual({
      neoral_tac: '2/2',
      everolimus: '1/0',
      pred: '5',
    });
  });
});

describe('who may review', () => {
  it('unassigned doctor gets 404 and nothing is written', async () => {
    const rowId = await seedRow(id.patientA, '2026-06-02', 'pending');
    const r = await review(rowId, as.doctor2(), { neoral_tac: '9/9' });
    expect(r.status).toBe(404);
    await expectNothingPersisted(rowId);
  });
  it('patient, caregiver and admin get 403 and nothing is written', async () => {
    const rowId = await seedRow(id.patientA, '2026-06-03', 'pending');
    for (const p of [as.patientA(), as.caregiverA(), as.admin()]) {
      const r = await review(rowId, p, { neoral_tac: '9/9' });
      expect(r.status).toBe(403);
    }
    await expectNothingPersisted(rowId);
  });
});

describe('row state guards', () => {
  it('an already-reviewed row returns 409; a DRAFT row (V21: invisible to doctors), unknown and non-uuid ids return 404', async () => {
    const draft = await seedRow(id.patientA, '2026-06-04', 'draft');
    const done = await seedRow(id.patientA, '2026-06-05', 'reviewed');
    expect((await review(draft, as.doctor1(), { pred: '5' })).status).toBe(404);
    expect((await review(done, as.doctor1(), { pred: '5' })).status).toBe(409);
    expect((await review(randomUUID(), as.doctor1(), { pred: '5' })).status).toBe(404);
    expect((await review('not-a-uuid', as.doctor1(), { pred: '5' })).status).toBe(404);
    expect(await countOf('dose_changes', draft)).toBe(0);
    expect(await countOf('doctor_responses', draft)).toBe(0);
    expect(await countOf('doctor_responses', done)).toBe(0);
    expect((await rowState(draft)).status).toBe('draft');
  });
});

describe('second review of the same row', () => {
  it('returns 409 and leaves one response and the original dose history', async () => {
    const rowId = await seedRow(id.patientA, '2026-06-06', 'pending');
    expect((await review(rowId, as.doctor1(), { neoral_tac: '3/2' })).status).toBe(200);
    const before = await rows(admin, 'SELECT * FROM dose_changes WHERE follow_up_row_id = $1', [
      rowId,
    ]);
    const again = await review(rowId, as.doctor1(), { neoral_tac: '4/4', pred: '7' });
    expect(again.status).toBe(409);
    expect(await countOf('doctor_responses', rowId)).toBe(1);
    const after = await rows(admin, 'SELECT * FROM dose_changes WHERE follow_up_row_id = $1', [
      rowId,
    ]);
    expect(after).toEqual(before);
    expect((await rowState(rowId)).doctor_prescribed_doses).toMatchObject({ neoral_tac: '3/2' });
  });

  it('racy duplicate: the real UNIQUE violation surfaces as 409 and rolls the attempt back', async () => {
    // Pending row that already has a response (seeded by admin); the friendly
    // responseExists pre-check is bypassed so only the DB constraint stops it.
    const rowId = await seedRow(id.patientA, '2026-06-07', 'pending');
    await admin.query(
      `INSERT INTO doctor_responses (id, follow_up_row_id, doctor_id) VALUES ($1,$2,$3)`,
      [randomUUID(), rowId, id.doctor1]
    );
    const racy = withRepoOverride((repo) => {
      repo.responseExists = async () => false;
    });
    const r = await callWith(racy, 'PUT', `/followup/rows/${rowId}/response`, as.doctor1(), {
      doctorPrescribedDoses: { neoral_tac: '5/5' },
      additionalTests: [],
    });
    expect(r.status).toBe(409);
    expect(r.json.error.code).toBe('CONFLICT');
    expect(await countOf('doctor_responses', rowId)).toBe(1);
    expect(await countOf('dose_changes', rowId)).toBe(0);
    const s = await rowState(rowId);
    expect(s.status).toBe('pending');
    expect(s.reviewed_by).toBeNull();
  });

  it('two concurrent reviews: exactly one 200 and one 409, one response, one consistent history', async () => {
    const rowId = await seedRow(id.patientA, '2026-06-08', 'pending');
    const [a, b] = await Promise.all([
      review(rowId, as.doctor1(), { neoral_tac: '3/2', pred: '6' }),
      review(rowId, as.doctor1(), { neoral_tac: '3/2', pred: '6' }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(await countOf('doctor_responses', rowId)).toBe(1);
    // neoral_tac 2/2->3/2 and pred 5->6: exactly one set, no duplicates.
    expect(await countOf('dose_changes', rowId)).toBe(2);
  });
});

describe('row locking', () => {
  it('findRowForReview locks the row (FOR UPDATE) until the review transaction ends', async () => {
    const rowId = await seedRow(id.patientA, '2026-06-20', 'pending');
    let lockError: { code?: string } | null = null;
    await pgDb.transaction(async (repo) => {
      await repo.setSessionContext({ userId: id.doctor1, role: 'doctor', patientId: null });
      expect(await repo.findRowForReview(rowId)).not.toBeNull();
      // A second session cannot take the row lock while the review holds it.
      try {
        await admin.query('SELECT 1 FROM follow_up_rows WHERE id = $1 FOR UPDATE NOWAIT', [rowId]);
      } catch (e) {
        lockError = e as { code?: string };
      }
    });
    expect(lockError).toMatchObject({ code: '55P03' });
    // Released after the transaction ends.
    await admin.query('SELECT 1 FROM follow_up_rows WHERE id = $1 FOR UPDATE NOWAIT', [rowId]);
  });
});

describe('atomicity: a failure mid-review persists nothing', () => {
  it('generic failure after dose_changes + row update rolls everything back (500)', async () => {
    const rowId = await seedRow(id.patientA, '2026-06-09', 'pending');
    const failing = withRepoOverride((repo) => {
      repo.insertResponse = async () => {
        throw new Error('simulated mid-review failure');
      };
    });
    const r = await callWith(failing, 'PUT', `/followup/rows/${rowId}/response`, as.doctor1(), {
      doctorPrescribedDoses: { neoral_tac: '3/2', pred: '6' },
      additionalTests: [],
    });
    expect(r.status).toBe(500);
    expect(r.raw).not.toContain('simulated');
    await expectNothingPersisted(rowId);
  });

  it('a real DB-side RLS rejection (42501) of the response insert is a 403 and rolls everything back', async () => {
    const rowId = await seedRow(id.patientA, '2026-06-10', 'pending');
    const real = withRepoOverride((repo) => {
      const insert = repo.insertResponse.bind(repo);
      // dr_doctor_insert WITH CHECK requires doctor_id = the session user.
      repo.insertResponse = (input) => insert({ ...input, doctorId: id.doctor2 });
    });
    const r = await callWith(real, 'PUT', `/followup/rows/${rowId}/response`, as.doctor1(), {
      doctorPrescribedDoses: { neoral_tac: '3/2' },
      additionalTests: [],
    });
    expect(r.status).toBe(403);
    await expectNothingPersisted(rowId);
  });
});

describe('isolation of reads', () => {
  it("an unassigned doctor and another patient cannot read A's response or history", async () => {
    const rowId = await seedRow(id.patientA, '2026-06-11', 'pending');
    expect((await review(rowId, as.doctor1(), { neoral_tac: '3/2' })).status).toBe(200);
    for (const p of [as.doctor2(), as.patientB()]) {
      const h = await call('GET', `/followup/rows/${rowId}/dose-changes`, p);
      expect(h.status).toBe(200);
      expect(h.json.data.doseChanges).toEqual([]);
      const g = await call('GET', `/followup/rows/${rowId}/response`, p);
      expect(g.status).toBe(404);
    }
    // The assigned doctor can read it.
    const ok = await call('GET', `/followup/rows/${rowId}/dose-changes`, as.doctor1());
    expect(ok.json.data.doseChanges).toHaveLength(1);
    expect((await call('GET', `/followup/rows/${rowId}/response`, as.doctor1())).status).toBe(200);
    // Non-uuid id: empty / 404, never a 500.
    expect(
      (await call('GET', '/followup/rows/nope/dose-changes', as.doctor1())).json.data.doseChanges
    ).toEqual([]);
    expect((await call('GET', '/followup/rows/nope/response', as.doctor1())).status).toBe(404);
  });
});

describe('append-only history and ordering', () => {
  it('the app role cannot UPDATE or DELETE dose_changes / doctor_responses', async () => {
    const rowId = await seedRow(id.patientA, '2026-06-12', 'pending');
    expect((await review(rowId, as.doctor1(), { neoral_tac: '3/2' })).status).toBe(200);
    const ctx = { userId: id.doctor1, role: 'doctor' as const, patientId: null };
    for (const sql of [
      `UPDATE dose_changes SET new_value = 'x' WHERE follow_up_row_id = $1`,
      `DELETE FROM dose_changes WHERE follow_up_row_id = $1`,
      `UPDATE doctor_responses SET clinical_notes = 'x' WHERE follow_up_row_id = $1`,
      `DELETE FROM doctor_responses WHERE follow_up_row_id = $1`,
    ]) {
      await expect(
        withRlsTransaction(app, ctx, (c) => c.query(sql, [rowId]))
      ).rejects.toMatchObject({ code: '42501' });
    }
    expect(await countOf('dose_changes', rowId)).toBe(1);
    expect(await countOf('doctor_responses', rowId)).toBe(1);
  });

  it('history is ordered by changed_at, then canonical dose-key order', async () => {
    const rowId = await seedRow(id.patientA, '2026-06-13', 'pending');
    expect(
      (await review(rowId, as.doctor1(), { pred: '6', aza_mpa: '1/1', neoral_tac: '3/2' })).status
    ).toBe(200);
    // A later, admin-seeded batch (re-review is impossible through the API).
    const later = new Date(REVIEW_TIME.getTime() + 60_000).toISOString();
    const earlier = new Date(REVIEW_TIME.getTime() - 60_000).toISOString();
    await admin.query(
      `INSERT INTO dose_changes (id, follow_up_row_id, field_name, old_value, new_value, changed_by, changed_at)
       VALUES ($1,$3,'pred','6','7',$4,$5), ($2,$3,'neoral_tac','2/2','2/3',$4,$6)`,
      [randomUUID(), randomUUID(), rowId, id.doctor1, later, earlier]
    );
    const h = await call('GET', `/followup/rows/${rowId}/dose-changes`, as.patientA());
    expect(
      h.json.data.doseChanges.map((c: { fieldName: string; newValue: string }) => [
        c.fieldName,
        c.newValue,
      ])
    ).toEqual([
      ['neoral_tac', '2/3'], // earlier batch
      ['neoral_tac', '3/2'], // review batch, DOSE_KEYS order
      ['aza_mpa', '1/1'],
      ['pred', '6'],
      ['pred', '7'], // later batch
    ]);
  });
});

describe('V20 (open item C): an assigned doctor may change only review + hospital-correction columns', () => {
  const ctx = { userId: undefined as unknown as string, role: 'doctor' as const, patientId: null };
  const doctor = () => ({ ...ctx, userId: id.doctor1 });
  const GUARD = { code: '42501', constraint: 'follow_up_rows_doctor_update_guard' };
  const ALL_COLS = `lab_values, drug_levels, patient_reported_doses, doctor_prescribed_doses,
      weight_kg, notes, pp_date, patient_id, status, submitted_at, created_at, reviewed_at,
      reviewed_by, engagement_hospital_id, engagement_hospital_name, corrected_by,
      corrected_at, correction_reason`;
  const snapshot = (rowId: string) =>
    rows(admin, `SELECT ${ALL_COLS} FROM follow_up_rows WHERE id = $1`, [rowId]);
  async function withHospital<T>(fn: (hosp: string) => Promise<T>): Promise<T> {
    const hosp = randomUUID();
    await admin.query(
      `INSERT INTO hospitals (id, hospital_code, hospital_name, hospital_type, created_by)
       VALUES ($1,$2,'DS Hospital','general','00000000-0000-0000-0000-000000000001')`,
      [hosp, `DS-${run}-${hosp.slice(0, 6)}`]
    );
    try {
      return await fn(hosp);
    } finally {
      await admin.query(
        'UPDATE follow_up_rows SET engagement_hospital_id = $2 WHERE engagement_hospital_id = $1',
        [hosp, VIRTUAL_HOSPITAL_ID]
      );
      await admin.query('DELETE FROM hospitals WHERE id = $1', [hosp]);
    }
  }
  const asDoctor = (sql: string, params: unknown[]) =>
    withRlsTransaction(app, doctor(), (c) => c.query(sql, params));

  const spoofs: [string, string, unknown[]][] = [
    ['lab_values', `lab_values = '{"hb":99}'::jsonb`, []],
    ['drug_levels', `drug_levels = '{"tac_level":1}'::jsonb`, []],
    ['patient_reported_doses', `patient_reported_doses = '{"pred":"99"}'::jsonb`, []],
    ['weight_kg', 'weight_kg = 1', []],
    ['notes', `notes = 'edited by doctor'`, []],
    ['pp_date', `pp_date = '2020-01-01'`, []],
    ['submitted_at', `submitted_at = now()`, []],
    ['created_at', `created_at = now()`, []],
    ['status back to draft', `status = 'draft'`, []],
    [
      'doctor_prescribed_doses without the transition',
      `doctor_prescribed_doses = '{"pred":"1"}'::jsonb`,
      [],
    ],
    ['reviewed_by without the transition', 'reviewed_by = $2', ['doctor1']],
    ['reviewed_at without the transition', 'reviewed_at = now()', []],
    ['status reviewed without reviewed_at/by', `status = 'reviewed'`, []],
    [
      'status reviewed, reviewed_by another user',
      `status = 'reviewed', reviewed_at = now(), reviewed_by = $2`,
      ['doctor2'],
    ],
    ['status reviewed, reviewed_by NULL', `status = 'reviewed', reviewed_at = now()`, []],
    [
      'correction audit forged without a hospital change',
      `corrected_by = $2, corrected_at = now(), correction_reason = 'x'`,
      ['doctor1'],
    ],
  ];
  for (const [i, [name, set, who]] of spoofs.entries()) {
    it(`rejects an UPDATE of ${name} (SQLSTATE 42501) and leaves the row unchanged`, async () => {
      const rowId = await seedRow(
        id.patientA,
        `2030-01-${String(i + 1).padStart(2, '0')}`,
        'pending'
      );
      try {
        const before = await snapshot(rowId);
        const params = who.length ? [rowId, id[who[0] as 'doctor1' | 'doctor2']] : [rowId];
        await expect(
          asDoctor(`UPDATE follow_up_rows SET ${set} WHERE id = $1`, params)
        ).rejects.toMatchObject(GUARD);
        expect(await snapshot(rowId)).toEqual(before);
      } finally {
        await admin.query('DELETE FROM follow_up_rows WHERE id = $1', [rowId]);
      }
    });
  }
  it('rejects moving a row to another patient, assigned (C) or not (B)', async () => {
    const rowId = await seedRow(id.patientA, '2026-06-21', 'pending');
    try {
      for (const target of [id.patientC, id.patientB]) {
        await expect(
          asDoctor('UPDATE follow_up_rows SET patient_id = $2 WHERE id = $1', [rowId, target])
        ).rejects.toMatchObject({ code: '42501' });
      }
      expect((await snapshot(rowId))[0]).toMatchObject({ patient_id: id.patientA });
    } finally {
      await admin.query('DELETE FROM follow_up_rows WHERE id = $1', [rowId]);
    }
  });
  it('rejects a reviewed row being reviewed again; a draft row matches 0 rows (V21: invisible)', async () => {
    const done = await seedRow(id.patientA, '2026-06-22', 'reviewed');
    const draft = await seedRow(id.patientA, '2026-06-23', 'draft');
    try {
      await expect(
        asDoctor(
          `UPDATE follow_up_rows SET doctor_prescribed_doses = '{"pred":"2"}'::jsonb, reviewed_at = now(), reviewed_by = $2 WHERE id = $1`,
          [done, id.doctor1]
        )
      ).rejects.toMatchObject(GUARD);
      // V21: the draft is invisible to the doctor, so the UPDATE matches nothing
      // (before V21 the V20 guard rejected it).
      const r = await asDoctor(
        `UPDATE follow_up_rows SET status = 'reviewed', reviewed_at = now(), reviewed_by = $2 WHERE id = $1`,
        [draft, id.doctor1]
      );
      expect(r.rowCount).toBe(0);
      expect((await rowState(draft)).status).toBe('draft');
    } finally {
      await admin.query('DELETE FROM follow_up_rows WHERE id = ANY($1)', [[done, draft]]);
    }
  });
  it('allows the review columns pending -> reviewed as the session user', async () => {
    const rowId = await seedRow(id.patientA, '2026-06-24', 'pending');
    try {
      // V36: the changed dose (patient reported pred 5 -> prescribed 4) needs its
      // dose_changes row in the same transaction.
      await withRlsTransaction(app, doctor(), async (c) => {
        await c.query(
          `INSERT INTO dose_changes (id, follow_up_row_id, field_name, old_value, new_value, changed_by)
           VALUES ($1,$2,'pred','5','4',$3)`,
          [randomUUID(), rowId, id.doctor1]
        );
        await c.query(
          `UPDATE follow_up_rows SET doctor_prescribed_doses = '{"pred":"4"}'::jsonb, status = 'reviewed',
             reviewed_at = now(), reviewed_by = $2 WHERE id = $1`,
          [rowId, id.doctor1]
        );
      });
      expect((await snapshot(rowId))[0]).toMatchObject({
        status: 'reviewed',
        reviewed_by: id.doctor1,
        doctor_prescribed_doses: { pred: '4' },
      });
    } finally {
      await admin.query('DELETE FROM follow_up_rows WHERE id = $1', [rowId]);
    }
  });
  it('a hospital change needs corrected_by = session user, corrected_at and a non-blank reason', async () => {
    await withHospital(async (hosp) => {
      const rowId = await seedRow(id.patientA, '2026-06-25', 'pending');
      try {
        const before = await snapshot(rowId);
        const base = `UPDATE follow_up_rows SET engagement_hospital_id = $2, engagement_hospital_name = 'DS Hospital'`;
        const bad: [string, string, unknown[]][] = [
          ['no audit at all', base, [rowId, hosp]],
          [
            'name only changed, no audit',
            `UPDATE follow_up_rows SET engagement_hospital_name = 'Renamed'`,
            [rowId],
          ],
          [
            'corrected_by another user',
            `${base}, corrected_by = $3, corrected_at = now(), correction_reason = 'r'`,
            [rowId, hosp, id.doctor2],
          ],
          [
            'corrected_by NULL',
            `${base}, corrected_at = now(), correction_reason = 'r'`,
            [rowId, hosp],
          ],
          [
            'no corrected_at',
            `${base}, corrected_by = $3, correction_reason = 'r'`,
            [rowId, hosp, id.doctor1],
          ],
          [
            'no reason',
            `${base}, corrected_by = $3, corrected_at = now()`,
            [rowId, hosp, id.doctor1],
          ],
          [
            'blank reason',
            `${base}, corrected_by = $3, corrected_at = now(), correction_reason = '  '`,
            [rowId, hosp, id.doctor1],
          ],
        ];
        for (const [, sql, params] of bad) {
          await expect(asDoctor(`${sql} WHERE id = $1`, params)).rejects.toMatchObject(GUARD);
        }
        expect(await snapshot(rowId)).toEqual(before);
        await asDoctor(
          `${base}, corrected_by = $3, corrected_at = now(), correction_reason = 'wrong hospital' WHERE id = $1`,
          [rowId, hosp, id.doctor1]
        );
        expect((await snapshot(rowId))[0]).toMatchObject({
          engagement_hospital_id: hosp,
          corrected_by: id.doctor1,
          correction_reason: 'wrong hospital',
        });
      } finally {
        await admin.query('DELETE FROM follow_up_rows WHERE id = $1', [rowId]);
      }
    });
  });
  it('is scoped to doctors: an admin session can still edit any column', async () => {
    const rowId = await seedRow(id.patientA, '2026-06-26', 'pending');
    try {
      await withRlsTransaction(app, { userId: id.adminUser, role: 'admin', patientId: null }, (c) =>
        c.query(`UPDATE follow_up_rows SET notes = 'admin edit' WHERE id = $1`, [rowId])
      );
      expect((await snapshot(rowId))[0]).toMatchObject({ notes: 'admin edit' });
    } finally {
      await admin.query('DELETE FROM follow_up_rows WHERE id = $1', [rowId]);
    }
  });
  it('the review path itself changes only the four review columns', async () => {
    const rowId = await seedRow(id.patientA, '2026-06-15', 'pending');
    const cols = `lab_values, drug_levels, patient_reported_doses, weight_kg, notes, pp_date,
      patient_id, engagement_hospital_id, engagement_hospital_name`;
    const q = `SELECT ${cols} FROM follow_up_rows WHERE id = $1`;
    const before = await rows(admin, q, [rowId]);
    expect((await review(rowId, as.doctor1(), { neoral_tac: '3/2' })).status).toBe(200);
    expect(await rows(admin, q, [rowId])).toEqual(before);
  });
});
describe('V21 (open item D): an assigned doctor sees only non-draft rows', () => {
  const sess = (userId: string, role: 'doctor' | 'admin') => ({ userId, role, patientId: null });
  const as1 = <T>(fn: (c: Parameters<Parameters<typeof withRlsTransaction>[2]>[0]) => Promise<T>) =>
    withRlsTransaction(app, sess(id.doctor1, 'doctor'), fn as never) as Promise<T>;
  const created: string[] = [];
  afterAll(async () => {
    if (created.length) {
      await admin.query('DELETE FROM follow_up_rows WHERE id = ANY($1)', [created]);
    }
  });
  async function seed(status: 'draft' | 'pending' | 'reviewed', date: string) {
    const rowId = await seedRow(id.patientA, date, status);
    created.push(rowId);
    return rowId;
  }
  it('raw SELECT as the assigned doctor returns pending and reviewed, never draft', async () => {
    const d = await seed('draft', '2027-01-01');
    const p = await seed('pending', '2027-01-02');
    const r = await seed('reviewed', '2027-01-03');
    const res = await as1((c) =>
      c.query('SELECT id, status FROM follow_up_rows WHERE id = ANY($1)', [[d, p, r]])
    );
    expect((res.rows as { id: string; status: string }[]).map((x) => x.id).sort()).toEqual(
      [p, r].sort()
    );
    expect((res.rows as { status: string }[]).some((x) => x.status === 'draft')).toBe(false);
  });
  it('a count over the patient rows excludes drafts for the doctor, includes them for admin', async () => {
    const d = await seed('draft', '2027-01-04');
    const q = 'SELECT count(*)::int AS n FROM follow_up_rows WHERE id = $1';
    expect((await as1((c) => c.query(q, [d]))).rows[0].n).toBe(0);
    const a = await withRlsTransaction(app, sess(id.adminUser, 'admin'), (c) => c.query(q, [d]));
    expect(a.rows[0].n).toBe(1);
  });
  it('SELECT ... FOR UPDATE and UPDATE on a draft match nothing and change nothing', async () => {
    const d = await seed('draft', '2027-01-05');
    const lock = await as1((c) =>
      c.query('SELECT id FROM follow_up_rows WHERE id = $1 FOR UPDATE', [d])
    );
    expect(lock.rowCount).toBe(0);
    const upd = await as1((c) =>
      c.query(
        `UPDATE follow_up_rows SET status = 'reviewed', reviewed_at = now(), reviewed_by = $2
          WHERE id = $1`,
        [d, id.doctor1]
      )
    );
    expect(upd.rowCount).toBe(0);
    const s = await rowState(d);
    expect(s.status).toBe('draft');
    expect(s.reviewed_by).toBeNull();
  });
  it('a draft is invisible even through the attachment/dose sub-selects (no child rows leak)', async () => {
    const d = await seed('draft', '2027-01-06');
    const res = await as1((c) =>
      c.query(
        `SELECT (SELECT count(*) FROM follow_up_rows WHERE id = $1)::int AS rows_seen,
                (SELECT count(*) FROM doctor_responses WHERE follow_up_row_id = $1)::int AS resp,
                (SELECT count(*) FROM dose_changes WHERE follow_up_row_id = $1)::int AS doses`,
        [d]
      )
    );
    expect(res.rows[0]).toEqual({ rows_seen: 0, resp: 0, doses: 0 });
  });
  it('a doctor cannot turn a pending row back into a draft', async () => {
    // Refused by the V20 trigger; V21 WITH CHECK is a second barrier on the same write.
    const p = await seed('pending', '2027-01-07');
    await expect(
      as1((c) => c.query(`UPDATE follow_up_rows SET status = 'draft' WHERE id = $1`, [p]))
    ).rejects.toMatchObject({ code: expect.stringMatching(/^(42501)$/) });
    expect((await rowState(p)).status).toBe('pending');
  });
  it('a patient still sees their own draft', async () => {
    const d = await seed('draft', '2027-01-08');
    const own = await withRlsTransaction(
      app,
      { userId: id.patientUserA, role: 'patient', patientId: id.patientA },
      (c) => c.query('SELECT id FROM follow_up_rows WHERE id = $1', [d])
    );
    expect(own.rowCount).toBe(1);
  });
  it('API: reviewing a draft is 404 and writes nothing; reviewing a pending row still works', async () => {
    const d = await seed('draft', '2027-01-09');
    const p = await seed('pending', '2027-01-10');
    expect((await review(d, as.doctor1(), { pred: '5' })).status).toBe(404);
    expect(await countOf('dose_changes', d)).toBe(0);
    expect(await countOf('doctor_responses', d)).toBe(0);
    expect((await rowState(d)).status).toBe('draft');
    expect((await review(p, as.doctor1(), { pred: '5' })).status).toBe(200);
    expect((await rowState(p)).status).toBe('reviewed');
  });
});
