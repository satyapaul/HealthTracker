/**
 * Milestones, reminders, the evaluator and the system-card posters against REAL
 * PostgreSQL, as `postopcare_app`. Drives the real milestone / followup / dose
 * handlers with the real pg adapters (reminder canceller and card posters
 * included).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { assertNotPrivileged, type Pool } from '@postopcare/common';
import { handlerWithDeps as milestoneHandler } from '../functions/milestone';
import {
  makePgEvaluatorDbTransactor,
  makePgMilestoneDbPort,
} from '../functions/milestone/adapters/pg';
import { evaluate } from '../functions/milestone/services/evaluator-service';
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
import { handlerWithDeps as doseHandler } from '../functions/dose';
import { makePgDoseDbPort } from '../functions/dose/adapters/pg';
import { makePgDoseSystemCardPoster } from '../functions/dose/adapters/pg-system-card';
import { VIRTUAL_HOSPITAL_ID, makeAdminPool, makeAppPool, rows } from './db';
import { callHandler, cleanWorld, principals, seedWorld, type World } from './world';
let admin: Pool;
let app: Pool;
let w: World;
let milestones: ReturnType<typeof milestoneHandler>;
let followups: ReturnType<typeof followupHandler>;
let doses: ReturnType<typeof doseHandler>;
const logger = { info: () => {}, warn: () => {}, error: () => {} };
const as = () => principals(w);
const isoDay = (offsetDays: number) =>
  new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
const remindersOf = (milestoneId: string) =>
  rows<{ status: string; reminder_type: string }>(
    admin,
    'SELECT status, reminder_type FROM reminder_schedules WHERE milestone_id = $1 ORDER BY reminder_type',
    [milestoneId]
  );
beforeAll(async () => {
  admin = makeAdminPool();
  app = makeAppPool(8);
  await assertNotPrivileged(app);
  w = await seedWorld(admin, 'ms');
  milestones = milestoneHandler({
    db: makePgMilestoneDbPort(app),
    ids: { uuid: () => randomUUID() },
    clock: { now: () => new Date() },
    logger,
    config: { tzOffsetMinutes: 330 },
  });
  followups = followupHandler({
    db: makePgFollowupDbPort(app),
    hospital: new DbHospitalPort(makePgHospitalLookup(app)),
    s3: new FakeS3(),
    uploadIntents: new FakeUploadIntentCache(),
    audit: { write: async () => {} },
    reminders: makePgReminderCanceller(app),
    systemCards: makePgFollowupSystemCardPoster(app),
    clock: { now: () => new Date() },
    ids: { uuid: () => randomUUID() },
    logger,
    config: { ...defaultConfig },
  });
  doses = doseHandler({
    db: makePgDoseDbPort(app),
    systemCards: makePgDoseSystemCardPoster(app),
    clock: { now: () => new Date() },
    ids: { uuid: () => randomUUID() },
    logger,
  });
});
afterAll(async () => {
  await cleanWorld(admin, w);
  await app.end();
  await admin.end();
});
describe('milestone pg adapter', () => {
  it('assigned doctor creates a milestone with four reminders; an unassigned doctor is denied', async () => {
    const ok = await callHandler(milestones, 'POST', '/milestones', as().doctor1(), {
      patientId: w.patientA,
      type: 'drug_level',
      title: 'Tac level',
      dueDate: isoDay(20),
    });
    expect(ok.status).toBe(201);
    const id = ok.json.data.id as string;
    expect((await remindersOf(id)).map((r) => r.status)).toEqual([
      'pending',
      'pending',
      'pending',
      'pending',
    ]);
    const denied = await callHandler(milestones, 'POST', '/milestones', as().doctor2(), {
      patientId: w.patientA,
      type: 'drug_level',
      title: 'x',
      dueDate: isoDay(20),
    });
    expect(denied.status).toBe(403);
    const mine = await callHandler(milestones, 'GET', '/milestones', as().patientA());
    expect(mine.json.data.milestones.map((m: { id: string }) => m.id)).toContain(id);
    const other = await callHandler(milestones, 'GET', '/milestones', as().patientB());
    expect(other.json.data.milestones).toEqual([]);
  });
  it('rejects a duplicate reminder for the same milestone and type (no duplicate reminders)', async () => {
    const [m] = await rows<{ id: string }>(
      admin,
      `INSERT INTO milestones (patient_id, type, title, due_date, source)
       VALUES ($1,'follow_up','dup',$2,'system') RETURNING id`,
      [w.patientB, isoDay(5)]
    );
    const ins = () =>
      admin.query(
        `INSERT INTO reminder_schedules (milestone_id, reminder_type, offset_days, scheduled_at)
         VALUES ($1,'advance',-3,now())`,
        [m.id]
      );
    await ins();
    await expect(ins()).rejects.toMatchObject({ code: '23505' });
  });
});
describe('evaluator pg adapter', () => {
  it('fires due reminders once, flags overdue milestones, and never re-picks a sent reminder', async () => {
    await admin.query(`UPDATE patients SET phone_number = '+919999900099' WHERE id = $1`, [
      w.patientB,
    ]);
    const [due] = await rows<{ id: string }>(
      admin,
      `INSERT INTO milestones (patient_id, type, title, due_date, source)
       VALUES ($1,'follow_up','due now',$2,'system') RETURNING id`,
      [w.patientB, isoDay(0)]
    );
    await admin.query(
      `INSERT INTO reminder_schedules (milestone_id, reminder_type, offset_days, scheduled_at)
       VALUES ($1,'due_day',0,now() - interval '1 hour')`,
      [due.id]
    );
    const [late] = await rows<{ id: string }>(
      admin,
      `INSERT INTO milestones (patient_id, type, title, due_date, source)
       VALUES ($1,'follow_up','late',$2,'system') RETURNING id`,
      [w.patientB, isoDay(-3)]
    );
    const enqueued: { milestoneId: string; dedupId: string; channel: string }[] = [];
    const evalDeps = {
      db: makePgEvaluatorDbTransactor(app),
      queue: {
        enqueue: async (i: { milestoneId: string; dedupId: string; channel: string }) =>
          void enqueued.push(i),
      },
      clock: { now: () => new Date() },
      logger,
      config: { windowHours: 48 },
    };
    await evaluate(evalDeps);
    const mine = enqueued.filter((e) => e.milestoneId === due.id);
    expect(mine.map((e) => e.channel)).toEqual(['sms']);
    expect((await remindersOf(due.id))[0].status).toBe('sent');
    const [lateRow] = await rows<{ status: string }>(
      admin,
      'SELECT status FROM milestones WHERE id = $1',
      [late.id]
    );
    expect(lateRow.status).toBe('overdue');
    await evaluate(evalDeps);
    expect(enqueued.filter((e) => e.milestoneId === due.id)).toHaveLength(1);
  });
});
describe('submit and review post PHI-free system cards and cancel reminders', () => {
  let rowId: string;
  let milestoneId: string;
  const cardsFor = (patientId: string) =>
    rows<{
      body: string;
      linked_follow_up_row_id: string | null;
      sender_role: string;
      sender_user_id: string | null;
    }>(
      admin,
      `SELECT m.body, m.linked_follow_up_row_id, m.sender_role, m.sender_user_id
         FROM chat_messages m JOIN chat_threads t ON t.id = m.thread_id
        WHERE t.patient_id = $1 AND m.sender_role = 'system' ORDER BY m.created_at, m.id`,
      [patientId]
    );
  it('submitting cancels pending reminders, completes the linked milestone and posts a card', async () => {
    const created = await callHandler(milestones, 'POST', '/milestones', as().doctor1(), {
      patientId: w.patientA,
      type: 'follow_up',
      title: 'Next follow-up',
      dueDate: isoDay(10),
    });
    milestoneId = created.json.data.id;
    const draft = await callHandler(followups, 'POST', '/followup/rows', as().patientA(), {
      ppDate: '2026-06-01',
      engagementHospitalId: VIRTUAL_HOSPITAL_ID,
      labValues: { hb: 10.2 },
      patientReportedDoses: { neoral_tac: '2/2', everolimus: '1/0', pred: '5' },
    });
    expect(draft.status).toBe(201);
    rowId = draft.json.data.id;
    const submit = await callHandler(
      followups,
      'PUT',
      `/followup/rows/${rowId}/submit`,
      as().patientA()
    );
    expect(submit.status).toBe(200);
    expect((await remindersOf(milestoneId)).every((r) => r.status === 'cancelled')).toBe(true);
    const [m] = await rows<{ status: string; linked_follow_up_row_id: string }>(
      admin,
      'SELECT status, linked_follow_up_row_id FROM milestones WHERE id = $1',
      [milestoneId]
    );
    expect(m).toEqual({ status: 'completed', linked_follow_up_row_id: rowId });
    const cards = await cardsFor(w.patientA);
    const card = cards.find((c) => c.linked_follow_up_row_id === rowId);
    expect(card?.sender_user_id).toBeNull();
    expect(card?.body).toContain('2026-06-01');
    expect(card?.body).toContain('Virtual');
    expect(card?.body).not.toMatch(/10\.2|2\/2/);
  });
  it('reviewing with a dose change posts a generic dose card (no drug values)', async () => {
    const review = await callHandler(
      doses,
      'PUT',
      `/followup/rows/${rowId}/response`,
      as().doctor1(),
      {
        doctorPrescribedDoses: { neoral_tac: '3/2', everolimus: '1/0', pred: '5' },
        additionalTests: [],
        clinicalNotes: 'secret note',
        nextFollowupIntervalDays: 14,
        doseChangeReason: 'adjust',
      }
    );
    expect(review.status).toBeLessThan(300);
    const doseCard = (await cardsFor(w.patientA)).find((c) =>
      c.body.includes('updated your prescribed doses')
    );
    expect(doseCard?.linked_follow_up_row_id).toBe(rowId);
    expect(doseCard?.body).not.toMatch(/3\/2|neoral|secret/);
  });
});
