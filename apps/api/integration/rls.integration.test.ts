/**
 * RLS / authorization integration tests against a REAL PostgreSQL 16.
 *
 * These retire the deferred DoD for WP 1.3 ("cross-patient access denied in
 * integration tests") and exercise the must-test invariants from
 * conventions.md. Unit tests with fakes can only SIMULATE these rules; here the
 * actual V3–V12 policies decide.
 *
 * Every assertion runs as `postopcare_app` (non-superuser) through the shared
 * `withRlsTransaction` helper — the same path the production adapters use.
 * Fixtures are seeded as the superuser and removed afterwards.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  assertNotPrivileged,
  withRlsTransaction,
  withTransaction,
  type Pool,
  type RlsContext,
} from '@postopcare/common';
import { VIRTUAL_HOSPITAL_ID, makeAdminPool, makeAppPool, rows } from './db';

const id = {
  adminUser: randomUUID(),
  doctor1: randomUUID(), // assigned to patient A
  doctor2: randomUUID(), // assigned to nobody
  patientUserA: randomUUID(),
  patientUserB: randomUUID(),
  patientA: randomUUID(),
  patientB: randomUUID(),
  rowA: randomUUID(),
  rowB: randomUUID(),
  careThreadA: randomUUID(),
  consultThreadA: randomUUID(),
  msgA: randomUUID(),
};

const as = {
  patientA: (): RlsContext => ({
    userId: id.patientUserA,
    role: 'patient',
    patientId: id.patientA,
  }),
  patientB: (): RlsContext => ({
    userId: id.patientUserB,
    role: 'patient',
    patientId: id.patientB,
  }),
  doctor1: (): RlsContext => ({ userId: id.doctor1, role: 'doctor', patientId: null }),
  doctor2: (): RlsContext => ({ userId: id.doctor2, role: 'doctor', patientId: null }),
  admin: (): RlsContext => ({ userId: id.adminUser, role: 'admin', patientId: null }),
};

let admin: Pool;
let app: Pool;

beforeAll(async () => {
  admin = makeAdminPool();
  app = makeAppPool();

  // The whole suite is meaningless if the app role can bypass RLS.
  await assertNotPrivileged(app);

  // users_email_or_phone_required: every user needs an email or a phone.
  const email = (u: string) => `${u}@rls-test.invalid`;
  await admin.query(
    `INSERT INTO users (id, role, display_name, email, status) VALUES
       ($1,'admin','Test Admin',$6,'active'),
       ($2,'doctor','Test Doctor 1',$7,'active'),
       ($3,'doctor','Test Doctor 2',$8,'active'),
       ($4,'patient','Test Patient User A',$9,'active'),
       ($5,'patient','Test Patient User B',$10,'active')`,
    [
      id.adminUser,
      id.doctor1,
      id.doctor2,
      id.patientUserA,
      id.patientUserB,
      email(id.adminUser),
      email(id.doctor1),
      email(id.doctor2),
      email(id.patientUserA),
      email(id.patientUserB),
    ]
  );
  await admin.query(
    `INSERT INTO patients (id, name, max_id) VALUES ($1,'Patient A',$3), ($2,'Patient B',$4)`,
    [id.patientA, id.patientB, `T-${id.patientA}`, `T-${id.patientB}`]
  );
  await admin.query(
    `INSERT INTO doctor_patient_assignments (doctor_id, patient_id, assigned_by)
     VALUES ($1,$2,$3)`,
    [id.doctor1, id.patientA, id.adminUser]
  );
  await admin.query(
    `INSERT INTO follow_up_rows
       (id, patient_id, pp_date, status, lab_values, engagement_hospital_id, engagement_hospital_name)
     VALUES
       ($1,$3,'2026-06-01','pending','{"hb":10.2}',$5,'Virtual'),
       ($2,$4,'2026-06-01','pending','{"hb":11.1}',$5,'Virtual')`,
    [id.rowA, id.rowB, id.patientA, id.patientB, VIRTUAL_HOSPITAL_ID]
  );
  await admin.query(
    `INSERT INTO chat_threads (id, patient_id, thread_type) VALUES
       ($1,$3,'patient_care_team'),
       ($2,$3,'doctor_internal_consult')`,
    [id.careThreadA, id.consultThreadA, id.patientA]
  );
  await admin.query(
    `INSERT INTO chat_messages (id, thread_id, sender_role, sender_user_id, body)
     VALUES ($1,$2,'patient',$3,'hello')`,
    [id.msgA, id.careThreadA, id.patientUserA]
  );
});

afterAll(async () => {
  // Cascades remove rows/threads/messages/assignments owned by these patients.
  await admin.query('DELETE FROM patients WHERE id = ANY($1)', [[id.patientA, id.patientB]]);
  await admin.query('DELETE FROM users WHERE id = ANY($1)', [
    [id.adminUser, id.doctor1, id.doctor2, id.patientUserA, id.patientUserB],
  ]);
  await app.end();
  await admin.end();
});

describe('the app connection is genuinely subject to RLS', () => {
  it('uses a non-superuser role without BYPASSRLS', async () => {
    const [r] = await rows<{ current_user: string; rolsuper: boolean; rolbypassrls: boolean }>(
      app,
      `SELECT current_user, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`
    );
    expect(r.current_user).toBe('postopcare_app');
    expect(r.rolsuper).toBe(false);
    expect(r.rolbypassrls).toBe(false);
  });
});

describe('patient isolation (cross-patient access denied)', () => {
  it('a patient sees only their own follow-up rows', async () => {
    const seen = await withRlsTransaction(app, as.patientA(), async (c) => {
      const r = await c.query('SELECT id FROM follow_up_rows WHERE id = ANY($1)', [
        [id.rowA, id.rowB],
      ]);
      return r.rows.map((x: { id: string }) => x.id);
    });
    expect(seen).toEqual([id.rowA]);
  });

  it("a patient cannot read another patient's row by id", async () => {
    const seen = await withRlsTransaction(app, as.patientA(), async (c) => {
      const r = await c.query('SELECT id FROM follow_up_rows WHERE id = $1', [id.rowB]);
      return r.rowCount;
    });
    expect(seen).toBe(0);
  });

  it("a patient cannot read another patient's chart", async () => {
    const seen = await withRlsTransaction(app, as.patientA(), async (c) => {
      const r = await c.query('SELECT id FROM patients WHERE id = ANY($1)', [
        [id.patientA, id.patientB],
      ]);
      return r.rows.map((x: { id: string }) => x.id);
    });
    expect(seen).toEqual([id.patientA]);
  });

  it('a patient cannot insert a follow-up row for another patient', async () => {
    await expect(
      withRlsTransaction(app, as.patientA(), (c) =>
        c.query(
          `INSERT INTO follow_up_rows
             (patient_id, pp_date, engagement_hospital_id, engagement_hospital_name)
           VALUES ($1,'2026-07-01',$2,'Virtual')`,
          [id.patientB, VIRTUAL_HOSPITAL_ID]
        )
      )
    ).rejects.toThrow(/row-level security/i);
  });

  it('a patient CAN insert a draft row for themselves', async () => {
    const created = await withRlsTransaction(app, as.patientA(), async (c) => {
      const r = await c.query(
        `INSERT INTO follow_up_rows
           (patient_id, pp_date, engagement_hospital_id, engagement_hospital_name)
         VALUES ($1,'2026-07-02',$2,'Virtual') RETURNING status`,
        [id.patientA, VIRTUAL_HOSPITAL_ID]
      );
      return r.rows[0].status as string;
    });
    expect(created).toBe('draft');
  });

  it('a submitted (pending) row is immutable to the patient', async () => {
    const updated = await withRlsTransaction(app, as.patientA(), async (c) => {
      const r = await c.query(`UPDATE follow_up_rows SET notes = 'tamper' WHERE id = $1`, [
        id.rowA,
      ]);
      return r.rowCount;
    });
    expect(updated).toBe(0);
    const [row] = await rows<{ notes: string | null }>(
      admin,
      'SELECT notes FROM follow_up_rows WHERE id = $1',
      [id.rowA]
    );
    expect(row.notes).toBeNull();
  });
});

describe('doctor access is gated on doctor_patient_assignments', () => {
  it('an assigned doctor sees their patient rows and chart, and nobody else', async () => {
    const seen = await withRlsTransaction(app, as.doctor1(), async (c) => {
      const f = await c.query('SELECT id FROM follow_up_rows WHERE id = ANY($1)', [
        [id.rowA, id.rowB],
      ]);
      const p = await c.query('SELECT id FROM patients WHERE id = ANY($1)', [
        [id.patientA, id.patientB],
      ]);
      return {
        rows: f.rows.map((x: { id: string }) => x.id),
        patients: p.rows.map((x: { id: string }) => x.id),
      };
    });
    expect(seen.rows).toEqual([id.rowA]);
    expect(seen.patients).toEqual([id.patientA]);
  });

  it('an unassigned doctor sees nothing (no leak)', async () => {
    const seen = await withRlsTransaction(app, as.doctor2(), async (c) => {
      const f = await c.query('SELECT id FROM follow_up_rows WHERE id = ANY($1)', [
        [id.rowA, id.rowB],
      ]);
      const p = await c.query('SELECT id FROM patients WHERE id = ANY($1)', [
        [id.patientA, id.patientB],
      ]);
      return { rows: f.rowCount, patients: p.rowCount };
    });
    expect(seen).toEqual({ rows: 0, patients: 0 });
  });

  it('an admin sees all patients', async () => {
    const seen = await withRlsTransaction(app, as.admin(), async (c) => {
      const r = await c.query('SELECT id FROM follow_up_rows WHERE id = ANY($1)', [
        [id.rowA, id.rowB],
      ]);
      return r.rowCount;
    });
    expect(seen).toBe(2);
  });
});

describe('fail-closed behaviour', () => {
  it('with NO session context a query returns no PHI rows (and does not error)', async () => {
    const seen = await withTransaction(app, async (c) => {
      const r = await c.query('SELECT id FROM follow_up_rows WHERE id = ANY($1)', [
        [id.rowA, id.rowB],
      ]);
      return r.rowCount;
    });
    expect(seen).toBe(0);
  });

  it('context does not leak to the next transaction on the same pooled connection', async () => {
    const single = makeAppPool(1); // force connection reuse
    try {
      const first = await withRlsTransaction(single, as.patientA(), async (c) => {
        const r = await c.query('SELECT id FROM follow_up_rows WHERE id = $1', [id.rowA]);
        return r.rowCount;
      });
      expect(first).toBe(1);

      // Same physical connection, but NO context applied this time.
      const second = await withTransaction(single, async (c) => {
        const r = await c.query('SELECT id FROM follow_up_rows WHERE id = $1', [id.rowA]);
        return r.rowCount;
      });
      expect(second).toBe(0);
    } finally {
      await single.end();
    }
  });
});

describe('hospital rule: engagement_hospital_id is required', () => {
  it('the database rejects a follow-up row with no engagement_hospital_id', async () => {
    await expect(
      withRlsTransaction(app, as.patientA(), (c) =>
        c.query(
          `INSERT INTO follow_up_rows (patient_id, pp_date, engagement_hospital_name)
           VALUES ($1,'2026-07-03','Virtual')`,
          [id.patientA]
        )
      )
    ).rejects.toThrow(/null value|not-null/i);
  });
});

describe('immutable records are append-only (every role, including admin)', () => {
  // conventions.md: dose-change history and chat transcripts have NO
  // UPDATE/DELETE paths. This must hold for admin too — an admin ALL policy
  // must not become a way to rewrite audit history. The strongest guarantee is
  // at the GRANT level (a missing policy only yields silent 0-row updates).
  const mutators: [string, () => RlsContext][] = [
    ['assigned doctor', as.doctor1],
    ['admin', as.admin],
  ];

  it.each(mutators)(
    'dose_changes: %s can never UPDATE or DELETE a recorded change',
    async (_label, ctx) => {
      const changeId = await withRlsTransaction(app, as.doctor1(), async (c) => {
        const r = await c.query(
          `INSERT INTO dose_changes (follow_up_row_id, field_name, old_value, new_value, changed_by)
           VALUES ($1,'pred','5','4',$2) RETURNING id`,
          [id.rowA, id.doctor1]
        );
        return r.rows[0].id as string;
      });

      await expect(
        withRlsTransaction(app, ctx(), (c) =>
          c.query(`UPDATE dose_changes SET new_value = '99' WHERE id = $1`, [changeId])
        )
      ).rejects.toThrow(/permission denied/i);
      await expect(
        withRlsTransaction(app, ctx(), (c) =>
          c.query('DELETE FROM dose_changes WHERE id = $1', [changeId])
        )
      ).rejects.toThrow(/permission denied/i);

      const [row] = await rows<{ new_value: string }>(
        admin,
        'SELECT new_value FROM dose_changes WHERE id = $1',
        [changeId]
      );
      expect(row.new_value).toBe('4'); // history is intact
    }
  );

  it.each(mutators)('doctor_responses: %s can never UPDATE or DELETE', async (_label, ctx) => {
    await expect(
      withRlsTransaction(app, ctx(), (c) =>
        c.query(`UPDATE doctor_responses SET clinical_notes = 'x'`)
      )
    ).rejects.toThrow(/permission denied/i);
    await expect(
      withRlsTransaction(app, ctx(), (c) => c.query('DELETE FROM doctor_responses'))
    ).rejects.toThrow(/permission denied/i);
  });

  it('an unassigned doctor cannot write a dose change', async () => {
    await expect(
      withRlsTransaction(app, as.doctor2(), (c) =>
        c.query(
          `INSERT INTO dose_changes (follow_up_row_id, field_name, old_value, new_value, changed_by)
           VALUES ($1,'pred','5','4',$2)`,
          [id.rowA, id.doctor2]
        )
      )
    ).rejects.toThrow(/row-level security/i);
  });

  it.each([
    ['patient', as.patientA],
    ['admin', as.admin],
  ] as [string, () => RlsContext][])(
    'chat_messages: %s can never UPDATE or DELETE (immutable transcript)',
    async (_label, ctx) => {
      await expect(
        withRlsTransaction(app, ctx(), (c) =>
          c.query(`UPDATE chat_messages SET body = 'edited' WHERE id = $1`, [id.msgA])
        )
      ).rejects.toThrow(/permission denied/i);
      await expect(
        withRlsTransaction(app, ctx(), (c) =>
          c.query('DELETE FROM chat_messages WHERE id = $1', [id.msgA])
        )
      ).rejects.toThrow(/permission denied/i);
      const [row] = await rows<{ body: string }>(
        admin,
        'SELECT body FROM chat_messages WHERE id = $1',
        [id.msgA]
      );
      expect(row.body).toBe('hello');
    }
  );

  it('read receipts still work through chat_mark_read() (the sole permitted mutation)', async () => {
    await withRlsTransaction(app, as.patientA(), (c) =>
      c.query('SELECT chat_mark_read($1, $2)', [id.msgA, id.patientUserA])
    );
    const [row] = await rows<{ read_by_user_ids: string[] }>(
      admin,
      'SELECT read_by_user_ids FROM chat_messages WHERE id = $1',
      [id.msgA]
    );
    expect(row.read_by_user_ids).toContain(id.patientUserA);
  });
});

describe('chat visibility', () => {
  it('a patient never sees the internal doctor-consult thread', async () => {
    const types = await withRlsTransaction(app, as.patientA(), async (c) => {
      const r = await c.query(
        'SELECT thread_type FROM chat_threads WHERE id = ANY($1) ORDER BY thread_type',
        [[id.careThreadA, id.consultThreadA]]
      );
      return r.rows.map((x: { thread_type: string }) => x.thread_type);
    });
    expect(types).toEqual(['patient_care_team']);
  });

  it("another patient cannot see this patient's care-team thread", async () => {
    const n = await withRlsTransaction(app, as.patientB(), async (c) => {
      const r = await c.query('SELECT id FROM chat_threads WHERE id = ANY($1)', [
        [id.careThreadA, id.consultThreadA],
      ]);
      return r.rowCount;
    });
    expect(n).toBe(0);
  });
});
