/**
 * WP 2.3 doctor-review Lambda unit tests. All dependencies are injected fakes —
 * no real AWS / DB. Covers the DoD (dose changes visibly distinct + audit rows)
 * plus the must-test invariants (unassigned/cross-patient doctor denied; review
 * only a pending row; one response per row; patient can read response + dose
 * history; dose_changes append-only / prescribed distinct from reported).
 */
import { describe, it, expect } from 'vitest';
import { route } from '../router';
import type { DoseRequest, Principal } from '../http';
import { DbConstraintError, DbPermissionError } from '@postopcare/common';
import { makeBundle } from './fakes';

function req(partial: Partial<DoseRequest> & Pick<DoseRequest, 'method' | 'path'>): DoseRequest {
  return { headers: {}, body: null, principal: null, pathParams: {}, ...partial };
}

function parse(body: string): {
  success: boolean;
  data: Record<string, unknown> | null;
  error: { code: string } | null;
} {
  return JSON.parse(body);
}

const doctor = (id: string): Principal => ({ userId: id, role: 'doctor', patientId: '' });
const patient = (patientId: string): Principal => ({
  userId: `user-${patientId}`,
  role: 'patient',
  patientId,
});

const ROW = 'row-1';

/** Seed a pending row for patient p1 with patient-reported doses + assign d1. */
function seedPendingRow(b: ReturnType<typeof makeBundle>): void {
  b.db.seedRow({
    id: ROW,
    patientId: 'p1',
    status: 'pending',
    patientReportedDoses: { neoral_tac: '2/2', pred: '5' },
  });
  b.db.assign('d1', 'p1');
}

describe('PUT /followup/rows/{id}/response (additional test dates)', () => {
  it('rejects an additional test with an out-of-range due_date (VALIDATION_ERROR)', async () => {
    const b = makeBundle(new Date('2026-06-10T10:00:00.000Z'));
    seedPendingRow(b);
    const res = await route(
      b.deps,
      req({
        method: 'PUT',
        path: `/followup/rows/${ROW}/response`,
        principal: doctor('d1'),
        body: JSON.stringify({
          doctorPrescribedDoses: { pred: '5' },
          additionalTests: [{ code: 'TAC_LEVEL', due_date: '40210-02-20' }],
        }),
      })
    );
    expect(res.statusCode).toBe(400);
    expect(parse(res.body).error?.code).toBe('VALIDATION_ERROR');
  });
});
describe('PUT /followup/rows/{id}/response (doctor review)', () => {
  it('records dose changes, writes the response, and marks the row reviewed', async () => {
    const b = makeBundle(new Date('2026-06-10T10:00:00.000Z'));
    seedPendingRow(b);

    const res = await route(
      b.deps,
      req({
        method: 'PUT',
        path: `/followup/rows/${ROW}/response`,
        principal: doctor('d1'),
        body: JSON.stringify({
          // Doctor prescribes: neoral_tac changed 2/2 -> 3/2, pred unchanged (5),
          // aza_mpa newly prescribed.
          doctorPrescribedDoses: { neoral_tac: '3/2', pred: '5', aza_mpa: '1/1' },
          clinicalNotes: 'Increase tac',
          nextFollowupIntervalDays: 14,
          additionalTests: [{ code: 'TAC_LEVEL', description: 'Repeat in 7 days' }],
        }),
      })
    );

    expect(res.statusCode).toBe(200);
    const data = parse(res.body).data as Record<string, unknown>;
    expect(data.status).toBe('reviewed');
    expect(data.responseId).toBe('id-3'); // 2 dose-change ids, then the response
    // Two dose changes recorded (neoral_tac changed, aza_mpa newly set); pred
    // unchanged so NOT recorded.
    const changes = data.doseChanges as {
      fieldName: string;
      oldValue: string | null;
      newValue: string;
    }[];
    expect(changes).toHaveLength(2);
    const byField = Object.fromEntries(changes.map((c) => [c.fieldName, c]));
    expect(byField.neoral_tac).toMatchObject({ oldValue: '2/2', newValue: '3/2' });
    expect(byField.aza_mpa).toMatchObject({ oldValue: null, newValue: '1/1' });
    expect(byField.pred).toBeUndefined();
    // Audit rows carry the acting doctor + timestamp.
    expect(b.db.doseChanges.every((c) => c.changedBy === 'd1')).toBe(true);
    expect(b.db.doseChanges.every((c) => c.changedAt === '2026-06-10T10:00:00.000Z')).toBe(true);
    // Prescribed doses are stored in a SEPARATE field from the patient-reported
    // doses (visually distinct — DoD).
    const row = b.db.rows.get(ROW)!;
    expect(row.patientReportedDoses).toEqual({ neoral_tac: '2/2', pred: '5' });
    expect(row.doctorPrescribedDoses).toEqual({ neoral_tac: '3/2', pred: '5', aza_mpa: '1/1' });
    // WP 5.2: a DoseChanged system card is posted with the changed fields.
    expect(b.systemCards.cards).toHaveLength(1);
    const card = b.systemCards.cards[0];
    expect(card.patientId).toBe('p1');
    expect(card.changes.map((c) => c.fieldName).sort()).toEqual(['aza_mpa', 'neoral_tac']);
  });

  it('does NOT post a system card when no doses changed', async () => {
    const b = makeBundle();
    seedPendingRow(b);
    await route(
      b.deps,
      req({
        method: 'PUT',
        path: `/followup/rows/${ROW}/response`,
        principal: doctor('d1'),
        // Prescribe exactly the patient-reported doses -> zero changes.
        body: JSON.stringify({
          doctorPrescribedDoses: { neoral_tac: '2/2', pred: '5' },
          additionalTests: [],
        }),
      })
    );
    expect(b.systemCards.cards).toHaveLength(0);
  });

  it('DENIES a doctor not assigned to the patient (404, no leak)', async () => {
    const b = makeBundle();
    seedPendingRow(b); // assigned to d1
    const res = await route(
      b.deps,
      req({
        method: 'PUT',
        path: `/followup/rows/${ROW}/response`,
        principal: doctor('d2'), // not assigned
        body: JSON.stringify({ doctorPrescribedDoses: { pred: '10' }, additionalTests: [] }),
      })
    );
    expect(res.statusCode).toBe(404);
    expect(b.db.responses.size).toBe(0);
    expect(b.db.doseChanges).toHaveLength(0);
  });

  it('a draft row is not found for a doctor (V21: drafts are invisible, 404 not 409)', async () => {
    const b = makeBundle();
    b.db.seedRow({ id: ROW, patientId: 'p1', status: 'draft', patientReportedDoses: {} });
    b.db.assign('d1', 'p1');
    const res = await route(
      b.deps,
      req({
        method: 'PUT',
        path: `/followup/rows/${ROW}/response`,
        principal: doctor('d1'),
        body: JSON.stringify({ doctorPrescribedDoses: { pred: '5' }, additionalTests: [] }),
      })
    );
    expect(res.statusCode).toBe(404);
    expect(b.db.responses.size).toBe(0);
    expect(b.db.doseChanges).toHaveLength(0);
  });

  it('rejects a second review of the same row (one response per row)', async () => {
    const b = makeBundle();
    seedPendingRow(b);
    const body = JSON.stringify({ doctorPrescribedDoses: { pred: '6' }, additionalTests: [] });
    await route(
      b.deps,
      req({ method: 'PUT', path: `/followup/rows/${ROW}/response`, principal: doctor('d1'), body })
    );
    // Row is now reviewed; a second attempt is a non-pending conflict.
    const res = await route(
      b.deps,
      req({ method: 'PUT', path: `/followup/rows/${ROW}/response`, principal: doctor('d1'), body })
    );
    expect(res.statusCode).toBe(409);
  });

  it('forbids a patient from submitting a review', async () => {
    const b = makeBundle();
    seedPendingRow(b);
    const res = await route(
      b.deps,
      req({
        method: 'PUT',
        path: `/followup/rows/${ROW}/response`,
        principal: patient('p1'),
        body: JSON.stringify({ doctorPrescribedDoses: { pred: '5' }, additionalTests: [] }),
      })
    );
    expect(res.statusCode).toBe(403);
    expect(parse(res.body).error?.code).toBe('FORBIDDEN');
  });

  it('rejects an unknown dose field key', async () => {
    const b = makeBundle();
    seedPendingRow(b);
    const res = await route(
      b.deps,
      req({
        method: 'PUT',
        path: `/followup/rows/${ROW}/response`,
        principal: doctor('d1'),
        body: JSON.stringify({ doctorPrescribedDoses: { wysolone: '5' }, additionalTests: [] }),
      })
    );
    expect(res.statusCode).toBe(400);
    expect(parse(res.body).error?.code).toBe('VALIDATION_ERROR');
  });

  it('rejects unauthenticated requests', async () => {
    const b = makeBundle();
    seedPendingRow(b);
    const res = await route(
      b.deps,
      req({
        method: 'PUT',
        path: `/followup/rows/${ROW}/response`,
        body: JSON.stringify({ doctorPrescribedDoses: {}, additionalTests: [] }),
      })
    );
    expect(res.statusCode).toBe(401);
  });
});

describe('GET dose history + response (RLS)', () => {
  async function reviewOnce(b: ReturnType<typeof makeBundle>): Promise<void> {
    await route(
      b.deps,
      req({
        method: 'PUT',
        path: `/followup/rows/${ROW}/response`,
        principal: doctor('d1'),
        body: JSON.stringify({
          doctorPrescribedDoses: { neoral_tac: '3/2' },
          clinicalNotes: 'ok',
          additionalTests: [],
        }),
      })
    );
  }

  it('the patient can read the dose-change history for their own row', async () => {
    const b = makeBundle();
    seedPendingRow(b);
    await reviewOnce(b);
    const res = await route(
      b.deps,
      req({ method: 'GET', path: `/followup/rows/${ROW}/dose-changes`, principal: patient('p1') })
    );
    expect(res.statusCode).toBe(200);
    const changes = (parse(res.body).data as { doseChanges: unknown[] }).doseChanges;
    expect(changes).toHaveLength(1);
  });

  it('another patient cannot read the dose history (empty)', async () => {
    const b = makeBundle();
    seedPendingRow(b);
    await reviewOnce(b);
    const res = await route(
      b.deps,
      req({ method: 'GET', path: `/followup/rows/${ROW}/dose-changes`, principal: patient('p2') })
    );
    expect(res.statusCode).toBe(200);
    const changes = (parse(res.body).data as { doseChanges: unknown[] }).doseChanges;
    expect(changes).toHaveLength(0);
  });

  it('the patient can read the doctor response; a stranger gets 404', async () => {
    const b = makeBundle();
    seedPendingRow(b);
    await reviewOnce(b);

    const own = await route(
      b.deps,
      req({ method: 'GET', path: `/followup/rows/${ROW}/response`, principal: patient('p1') })
    );
    expect(own.statusCode).toBe(200);
    expect((parse(own.body).data as Record<string, unknown>).followUpRowId).toBe(ROW);

    const stranger = await route(
      b.deps,
      req({ method: 'GET', path: `/followup/rows/${ROW}/response`, principal: patient('p2') })
    );
    expect(stranger.statusCode).toBe(404);
  });

  it('404 when no response exists yet', async () => {
    const b = makeBundle();
    seedPendingRow(b);
    const res = await route(
      b.deps,
      req({ method: 'GET', path: `/followup/rows/${ROW}/response`, principal: patient('p1') })
    );
    expect(res.statusCode).toBe(404);
  });
});

describe('routing', () => {
  it('unknown route returns 404', async () => {
    const b = makeBundle();
    const res = await route(b.deps, req({ method: 'GET', path: '/nope', principal: doctor('d1') }));
    expect(res.statusCode).toBe(404);
  });
});

describe('DB constraint error mapping on review', () => {
  const put = (b: ReturnType<typeof makeBundle>) =>
    route(
      b.deps,
      req({
        method: 'PUT',
        path: `/followup/rows/${ROW}/response`,
        principal: doctor('d1'),
        body: JSON.stringify({ doctorPrescribedDoses: { neoral_tac: '3/2' }, additionalTests: [] }),
      })
    );
  it('maps a unique violation on the response to 409 CONFLICT', async () => {
    const b = makeBundle();
    seedPendingRow(b);
    b.db.insertResponseError = new DbConstraintError(
      'unique',
      'doctor_responses_follow_up_row_id_key'
    );
    const res = await put(b);
    expect(res.statusCode).toBe(409);
    expect(parse(res.body).error?.code).toBe('CONFLICT');
    expect(res.body).not.toContain('doctor_responses_follow_up_row_id_key');
  });
  it('maps a foreign-key violation to 400 VALIDATION_ERROR', async () => {
    const b = makeBundle();
    seedPendingRow(b);
    b.db.insertResponseError = new DbConstraintError('foreign_key', 'some_fk');
    const res = await put(b);
    expect(res.statusCode).toBe(400);
    expect(parse(res.body).error?.code).toBe('VALIDATION_ERROR');
    expect(res.body).not.toContain('some_fk');
  });
  it('leaves a non-constraint error as a 500 with no internals', async () => {
    const b = makeBundle();
    seedPendingRow(b);
    b.db.insertResponseError = new Error('connection reset secret-detail');
    const res = await put(b);
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain('secret-detail');
  });
});
describe('V20: the review update is the only doctor write the guard allows (fake models it)', () => {
  it('markReviewed as the session doctor succeeds on a pending row', async () => {
    const b = makeBundle();
    seedPendingRow(b);
    await b.db.setSessionContext({ userId: 'd1', role: 'doctor', patientId: null });
    await b.db.markReviewed(ROW, { neoral_tac: '3/2' }, 'd1', '2026-06-10T10:00:00.000Z');
    expect(b.db.rows.get(ROW)!.status).toBe('reviewed');
  });
  it('markReviewed with reviewed_by of another user is refused and changes nothing', async () => {
    const b = makeBundle();
    seedPendingRow(b);
    await b.db.setSessionContext({ userId: 'd1', role: 'doctor', patientId: null });
    await expect(
      b.db.markReviewed(ROW, { neoral_tac: '3/2' }, 'someone-else', '2026-06-10T10:00:00.000Z')
    ).rejects.toThrow();
    expect(b.db.rows.get(ROW)!.status).toBe('pending');
  });
});
describe('PUT /followup/rows/{id}/prescription (amend a reviewed row)', () => {
  const PATH = `/followup/rows/${ROW}/prescription`;
  function seedReviewedRow(b: ReturnType<typeof makeBundle>): void {
    b.db.seedRow({
      id: ROW,
      patientId: 'p1',
      status: 'reviewed',
      patientReportedDoses: { neoral_tac: '2/2', pred: '5' },
      doctorPrescribedDoses: { neoral_tac: '3/2', pred: '5' },
    });
    b.db.assign('d1', 'p1');
  }
  const amend = (b: ReturnType<typeof makeBundle>, principal: Principal | null, doses: unknown) =>
    route(
      b.deps,
      req({
        method: 'PUT',
        path: PATH,
        principal,
        body: JSON.stringify({ doctorPrescribedDoses: doses, doseChangeReason: 'lab recheck' }),
      })
    );
  it('appends a dose_changes row per changed field and updates the doses', async () => {
    const b = makeBundle();
    seedReviewedRow(b);
    const res = await amend(b, doctor('d1'), { neoral_tac: '4/3', pred: '5' });
    expect(res.statusCode).toBe(200);
    const data = parse(res.body).data as Record<string, unknown>;
    const changes = data.doseChanges as { fieldName: string; oldValue: string; newValue: string }[];
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ fieldName: 'neoral_tac', oldValue: '3/2', newValue: '4/3' });
    expect(data.doctorPrescribedDoses).toEqual({ neoral_tac: '4/3', pred: '5' });
    expect(b.db.doseChanges).toHaveLength(1);
    expect(b.db.doseChanges[0].reason).toBe('lab recheck');
    expect(b.db.rows.get(ROW)?.status).toBe('reviewed');
    expect(b.systemCards.cards).toHaveLength(1);
  });
  it('keeps unlisted dose keys (partial amendment)', async () => {
    const b = makeBundle();
    seedReviewedRow(b);
    const res = await amend(b, doctor('d1'), { everolimus: '0.5' });
    expect(res.statusCode).toBe(200);
    expect(b.db.rows.get(ROW)?.doctorPrescribedDoses).toEqual({
      neoral_tac: '3/2',
      pred: '5',
      everolimus: '0.5',
    });
  });
  it('rejects an amendment that changes nothing with 400', async () => {
    const b = makeBundle();
    seedReviewedRow(b);
    const res = await amend(b, doctor('d1'), { neoral_tac: '3/2' });
    expect(res.statusCode).toBe(400);
    expect(parse(res.body).error?.code).toBe('VALIDATION_ERROR');
    expect(b.db.doseChanges).toHaveLength(0);
  });
  it('forbids a patient (403)', async () => {
    const b = makeBundle();
    seedReviewedRow(b);
    const res = await amend(b, patient('p1'), { neoral_tac: '4/3' });
    expect(res.statusCode).toBe(403);
    expect(b.db.doseChanges).toHaveLength(0);
  });
  it('a pending row cannot be amended (409)', async () => {
    const b = makeBundle();
    seedPendingRow(b);
    const res = await amend(b, doctor('d1'), { neoral_tac: '4/3' });
    expect(res.statusCode).toBe(409);
    expect(parse(res.body).error?.code).toBe('CONFLICT');
  });
  it('an unassigned doctor gets 404', async () => {
    const b = makeBundle();
    seedReviewedRow(b);
    const res = await amend(b, doctor('d2'), { neoral_tac: '4/3' });
    expect(res.statusCode).toBe(404);
  });
  it('maps a DB permission error (42501) to 403', async () => {
    const b = makeBundle();
    seedReviewedRow(b);
    b.db.amendPrescription = async () => {
      throw new DbPermissionError('follow_up_rows_doctor_update_guard');
    };
    const res = await amend(b, doctor('d1'), { neoral_tac: '4/3' });
    expect(res.statusCode).toBe(403);
    expect(parse(res.body).error?.code).toBe('FORBIDDEN');
  });
  it('rejects unauthenticated requests (401)', async () => {
    const b = makeBundle();
    seedReviewedRow(b);
    const res = await amend(b, null, { neoral_tac: '4/3' });
    expect(res.statusCode).toBe(401);
  });
});
