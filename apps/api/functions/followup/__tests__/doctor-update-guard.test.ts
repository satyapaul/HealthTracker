/**
 * V20 (open item C): an assigned doctor may change only the review columns and,
 * with a correction audit, the engagement hospital. These tests drive the fake's
 * model of the follow_up_rows_doctor_update_guard trigger; the real trigger is
 * covered in integration/followup.integration.test.ts.
 */
import { describe, it, expect } from 'vitest';
import { DbPermissionError } from '@postopcare/common';
import type { SessionContext } from '../ports/db';
import { makeBundle, type FakeRow } from './fakes';

const T0 = '2026-06-01T09:00:00.000Z';
const T1 = '2026-06-02T09:00:00.000Z';

function setup(status: FakeRow['status'] = 'pending') {
  const b = makeBundle();
  const row: FakeRow = {
    id: 'r1',
    patientId: 'p1',
    ppDate: '2026-06-01',
    status,
    labValues: { hb: 10 },
    drugLevels: {},
    patientReportedDoses: { neoral_tac: '2/2' },
    doctorPrescribedDoses: null,
    weightKg: 60,
    notes: 'n',
    engagementHospitalId: 'hosp-1',
    engagementHospitalName: 'Test Hospital',
    submittedAt: T0,
    reviewedAt: null,
    reviewedBy: null,
    createdAt: T0,
    updatedAt: T0,
  };
  b.db.rows.set('r1', row);
  b.db.assign('doc-1', 'p1');
  return b;
}
const asDoctor = (b: ReturnType<typeof setup>, userId = 'doc-1') =>
  b.db.setSessionContext({ userId, role: 'doctor', patientId: '' } as SessionContext);

const review = {
  status: 'reviewed' as const,
  doctorPrescribedDoses: { neoral_tac: '3/3' },
  reviewedAt: T1,
  reviewedBy: 'doc-1',
};
const correction = {
  engagementHospitalId: 'hosp-2',
  engagementHospitalName: 'Other Hospital',
  correctedBy: 'doc-1',
  correctedAt: T1,
  correctionReason: 'wrong hospital picked',
};

describe('V20: doctor may change review + hospital-correction columns only', () => {
  it('allows the pending -> reviewed review columns', async () => {
    const b = setup();
    await asDoctor(b);
    await expect(b.db.rawUpdate('r1', review)).resolves.toBe(true);
    expect(b.db.rows.get('r1')!.status).toBe('reviewed');
  });

  it('allows a hospital change with a full correction audit (also on a reviewed row)', async () => {
    const b = setup('reviewed');
    await asDoctor(b);
    await expect(b.db.rawUpdate('r1', correction)).resolves.toBe(true);
    expect(b.db.rows.get('r1')!.engagementHospitalId).toBe('hosp-2');
  });

  const spoofs: [string, Record<string, unknown>][] = [
    ['lab_values', { labValues: { hb: 99 } }],
    ['drug_levels', { drugLevels: { tac_level: 5 } }],
    ['patient_reported_doses', { patientReportedDoses: { neoral_tac: '9/9' } }],
    ['weight_kg', { weightKg: 1 }],
    ['notes', { notes: 'edited' }],
    ['pp_date', { ppDate: '2026-01-01' }],
    ['patient_id (to another assigned patient)', { patientId: 'p2' }],
    ['submitted_at', { submittedAt: T1 }],
    ['created_at', { createdAt: T1 }],
    ['status pending -> draft', { status: 'draft' }],
    ['status reviewed without reviewed_at', { ...review, reviewedAt: null }],
    ['status reviewed with reviewed_by of another user', { ...review, reviewedBy: 'doc-2' }],
    ['status reviewed alone, without reviewed_by', { status: 'reviewed' }],
    ['doctor_prescribed_doses without the transition', { doctorPrescribedDoses: { pred: '5' } }],
    ['reviewed_by without the transition', { reviewedBy: 'doc-1' }],
    ['hospital change with no correction audit', { engagementHospitalId: 'hosp-2' }],
    ['hospital name change with no correction audit', { engagementHospitalName: 'X' }],
    ['hospital change, corrected_by another user', { ...correction, correctedBy: 'doc-2' }],
    ['hospital change, no corrected_at', { ...correction, correctedAt: null }],
    ['hospital change, no reason', { ...correction, correctionReason: null }],
    ['hospital change, blank reason', { ...correction, correctionReason: '   ' }],
    [
      'correction audit forged without a hospital change',
      { correctedBy: 'doc-1', correctedAt: T1, correctionReason: 'x' },
    ],
  ];
  for (const [name, patch] of spoofs) {
    it(`raw update of ${name} is rejected and the row is unchanged`, async () => {
      const b = setup();
      await asDoctor(b);
      const before = { ...b.db.rows.get('r1')! };
      await expect(b.db.rawUpdate('r1', patch)).rejects.toBeInstanceOf(DbPermissionError);
      expect(b.db.rows.get('r1')).toEqual(before);
    });
  }

  it('a reviewed row cannot be reviewed again', async () => {
    const b = setup('reviewed');
    await asDoctor(b);
    await expect(
      b.db.rawUpdate('r1', { doctorPrescribedDoses: { pred: '5' }, reviewedAt: T1 })
    ).rejects.toBeInstanceOf(DbPermissionError);
  });

  it('an unassigned doctor cannot see the row at all', async () => {
    const b = setup();
    await asDoctor(b, 'doc-9');
    await expect(b.db.rawUpdate('r1', review)).resolves.toBe(false);
  });

  it('an admin session is not restricted by the doctor guard', async () => {
    const b = setup();
    await b.db.setSessionContext({ userId: 'adm', role: 'admin', patientId: '' } as SessionContext);
    await expect(b.db.rawUpdate('r1', { notes: 'admin edit' })).resolves.toBe(true);
  });
});
