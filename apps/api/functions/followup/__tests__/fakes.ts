/**
 * In-memory fakes for the followup ports. No real IO. The FakeDb honors the
 * same RLS visibility + draft-only-edit rules the V5 policies enforce in
 * PostgreSQL, so unit tests can assert cross-patient denial and draft
 * immutability without a database.
 */
import { DbPermissionError } from '@postopcare/common';
import type { FollowupDeps } from '../deps';
import type { Clock } from '../ports/clock';
import type { IdGenerator } from '../ports/ids';
import type { HospitalPort, HospitalRef } from '../ports/hospital';
import { FakeAudit } from '../../auth/__tests__/fakes-core';
import type {
  S3Port,
  UploadIntentCache,
  UploadIntent,
  PresignedUpload,
  PresignGetOptions,
  PresignedDownload,
} from '../ports/storage';
import type { ReminderCanceller, ReminderCancellation } from '../ports/reminders';
import type { SystemCardPoster } from '../ports/system-card';
import type { FollowupConfig } from '../deps';
import type { Logger } from '../logger';
import type {
  AttachmentRecord,
  AttachmentRepository,
  DbPort,
  FollowupRepository,
  FollowupRowRecord,
  FollowupRowUpdateInput,
  NewAttachmentInput,
  NewFollowupRowInput,
  SessionContext,
} from '../ports/db';

export class FakeIds implements IdGenerator {
  private n = 0;
  uuid(): string {
    this.n += 1;
    return `row-uuid-${this.n}`;
  }
}

export class FixedClock implements Clock {
  constructor(private current: Date) {}
  now(): Date {
    return this.current;
  }
  set(next: Date): void {
    this.current = next;
  }
}

export const noopLogger: Logger = { info: () => {}, warn: () => {}, error: () => {} };

/**
 * A simple allowlist HospitalPort for followup/attachment tests that only need
 * "this hospital id is valid for the engagement". The real Virtual-or-
 * affiliation RULE (DbHospitalPort) is exercised in hospital.test.ts.
 */
export class FakeHospital implements HospitalPort {
  constructor(private known: Map<string, string> = new Map([['hosp-1', 'Test Hospital']])) {}
  add(id: string, name: string): void {
    this.known.set(id, name);
  }
  async resolveForEngagement(_patientId: string, id: string): Promise<HospitalRef | null> {
    const name = this.known.get(id);
    return name ? { id, name } : null;
  }
}

/**
 * Models the V19 trigger follow_up_rows_patient_update_guard for patient/caregiver
 * sessions: only a draft is writable; status may stay draft or go draft -> pending
 * (then submitted_at must be set); doctor-owned and identity columns are immutable.
 * Violations throw DbPermissionError (what the pg adapter raises for SQLSTATE 42501).
 */
export function assertPatientUpdateAllowed(
  role: string | undefined,
  before: FollowupRowRecord,
  after: FollowupRowRecord
): void {
  if (role !== 'patient' && role !== 'caregiver') return;
  const transition = before.status === 'draft' && after.status === 'pending';
  const json = (v: unknown) => JSON.stringify(v ?? null);
  if (
    before.status !== 'draft' ||
    (after.status !== before.status && !transition) ||
    after.id !== before.id ||
    after.patientId !== before.patientId ||
    after.createdAt !== before.createdAt ||
    json(after.doctorPrescribedDoses) !== json(before.doctorPrescribedDoses) ||
    after.reviewedAt !== before.reviewedAt ||
    after.reviewedBy !== before.reviewedBy ||
    (after.submittedAt !== before.submittedAt && !transition) ||
    (transition && after.submittedAt === null)
  ) {
    throw new DbPermissionError('follow_up_rows_patient_update_guard');
  }
}
/**
 * Models the V23 policy fur_patient_insert WITH CHECK for patient/caregiver sessions:
 * the row must belong to the caller's own patient, be a draft, and carry no
 * doctor-owned or submit values. Violations throw DbPermissionError (what the pg
 * adapter raises for the SQLSTATE 42501 that RLS reports).
 */
export function assertPatientInsertAllowed(
  ctx: SessionContext | null,
  row: FollowupRowRecord & {
    correctedBy?: string | null;
    correctedAt?: string | null;
    correctionReason?: string | null;
  }
): void {
  if (ctx?.role !== 'patient' && ctx?.role !== 'caregiver') return;
  if (
    !ctx.patientId ||
    row.patientId !== ctx.patientId ||
    row.status !== 'draft' ||
    (row.doctorPrescribedDoses ?? null) !== null ||
    (row.reviewedAt ?? null) !== null ||
    (row.reviewedBy ?? null) !== null ||
    (row.correctedBy ?? null) !== null ||
    (row.correctedAt ?? null) !== null ||
    (row.correctionReason ?? null) !== null ||
    (row.submittedAt ?? null) !== null
  ) {
    throw new DbPermissionError('follow_up_rows');
  }
}

/** A row plus the hospital-correction audit columns the port type does not expose. */
export type FakeRow = FollowupRowRecord & {
  correctedBy?: string | null;
  correctedAt?: string | null;
  correctionReason?: string | null;
};
/**
 * Models the V20 trigger follow_up_rows_doctor_update_guard for doctor sessions: a doctor
 * may change only (1) the review columns, together, in pending -> reviewed with
 * reviewed_at set and reviewed_by = the session user, and (2) the engagement hospital,
 * which then requires corrected_by = the session user, a new corrected_at and a non-blank
 * correction_reason. Everything else is immutable. Violations throw DbPermissionError
 * (what the pg adapter raises for SQLSTATE 42501).
 */
export function assertDoctorUpdateAllowed(
  role: string | undefined,
  userId: string | undefined,
  before: FakeRow,
  after: FakeRow
): void {
  if (role !== 'doctor') return;
  const json = (v: unknown) => JSON.stringify(v ?? null);
  const nul = (v: unknown) => v ?? null;
  const review = before.status === 'pending' && after.status === 'reviewed';
  const hospital =
    after.engagementHospitalId !== before.engagementHospitalId ||
    after.engagementHospitalName !== before.engagementHospitalName;
  const reviewChanged =
    after.status !== before.status ||
    json(after.doctorPrescribedDoses) !== json(before.doctorPrescribedDoses) ||
    nul(after.reviewedAt) !== nul(before.reviewedAt) ||
    nul(after.reviewedBy) !== nul(before.reviewedBy);
  const corrChanged =
    nul(after.correctedBy) !== nul(before.correctedBy) ||
    nul(after.correctedAt) !== nul(before.correctedAt) ||
    nul(after.correctionReason) !== nul(before.correctionReason);
  if (
    after.id !== before.id ||
    after.patientId !== before.patientId ||
    after.ppDate !== before.ppDate ||
    json(after.labValues) !== json(before.labValues) ||
    json(after.drugLevels) !== json(before.drugLevels) ||
    json(after.patientReportedDoses) !== json(before.patientReportedDoses) ||
    nul(after.weightKg) !== nul(before.weightKg) ||
    nul(after.notes) !== nul(before.notes) ||
    nul(after.submittedAt) !== nul(before.submittedAt) ||
    after.createdAt !== before.createdAt ||
    (reviewChanged && !review) ||
    (review && (nul(after.reviewedAt) === null || nul(after.reviewedBy) !== nul(userId))) ||
    (corrChanged && !hospital) ||
    (hospital &&
      (nul(after.correctedBy) !== nul(userId) ||
        nul(after.correctedAt) === null ||
        nul(after.correctedAt) === nul(before.correctedAt) ||
        !after.correctionReason ||
        after.correctionReason.trim() === ''))
  ) {
    throw new DbPermissionError('follow_up_rows_doctor_update_guard');
  }
}
/**
 * In-memory follow-up repository enforcing V5 RLS semantics against the last-set
 * session context:
 *   - patient/caregiver: only rows with patient_id === ctx.patientId visible;
 *     UPDATE allowed only while status === 'draft'.
 *   - admin: all rows visible.
 *   - doctor: non-draft rows (V21) for assigned patients only (mirrors the V6
 *     fur_doctor_select policy joined through doctor_patient_assignments);
 *     unassigned -> none.
 */
export class FakeDb implements DbPort, FollowupRepository, AttachmentRepository {
  public rows = new Map<string, FollowupRowRecord>();
  public attachments: AttachmentRecord[] = [];
  public contexts: SessionContext[] = [];
  /** doctorUserId -> set of patientIds the doctor is assigned to (V6 join). */
  public assignments = new Map<string, Set<string>>();
  private ctx: SessionContext | null = null;

  constructor(private clock: Clock) {}

  /** Test helper: assign a doctor to a patient (doctor_patient_assignments). */
  assign(doctorUserId: string, patientId: string): void {
    if (!this.assignments.has(doctorUserId)) this.assignments.set(doctorUserId, new Set());
    this.assignments.get(doctorUserId)!.add(patientId);
  }

  async transaction<T>(
    fn: (repo: FollowupRepository & AttachmentRepository) => Promise<T>
  ): Promise<T> {
    return fn(this);
  }

  async setSessionContext(ctx: SessionContext): Promise<void> {
    this.ctx = ctx;
    this.contexts.push(ctx);
  }

  private canSee(row: FollowupRowRecord): boolean {
    const ctx = this.ctx;
    if (!ctx) return false;
    if (ctx.role === 'admin') return true;
    if (ctx.role === 'patient' || ctx.role === 'caregiver') {
      return !!ctx.patientId && row.patientId === ctx.patientId;
    }
    if (ctx.role === 'doctor') {
      // V6 fur_doctor_select as tightened by V21: assigned patients, non-draft rows only.
      return (
        row.status !== 'draft' && (this.assignments.get(ctx.userId)?.has(row.patientId) ?? false)
      );
    }
    return false;
  }

  /** Test helper: columns a crafted INSERT would add on top of the API's draft values. */
  public forgeNextInsert: Partial<FakeRow> | null = null;
  async createRow(input: NewFollowupRowInput): Promise<FollowupRowRecord> {
    const now = this.clock.now().toISOString();
    const record: FakeRow = {
      id: input.id,
      patientId: input.patientId,
      ppDate: input.ppDate,
      status: 'draft',
      labValues: input.labValues,
      drugLevels: input.drugLevels,
      patientReportedDoses: input.patientReportedDoses,
      doctorPrescribedDoses: null,
      weightKg: input.weightKg,
      notes: input.notes,
      engagementHospitalId: input.engagementHospitalId,
      engagementHospitalName: input.engagementHospitalName,
      submittedAt: null,
      reviewedAt: null,
      reviewedBy: null,
      createdAt: now,
      updatedAt: now,
      ...(this.forgeNextInsert ?? {}),
    };
    this.forgeNextInsert = null;
    assertPatientInsertAllowed(this.ctx, record);
    this.rows.set(record.id, record);
    return { ...record };
  }

  async findRowById(id: string): Promise<FollowupRowRecord | null> {
    const row = this.rows.get(id);
    if (!row || !this.canSee(row)) return null;
    return { ...row };
  }

  async existsForDate(patientId: string, ppDate: string): Promise<boolean> {
    for (const row of this.rows.values()) {
      if (row.patientId === patientId && row.ppDate === ppDate) return true;
    }
    return false;
  }

  async updateRow(id: string, input: FollowupRowUpdateInput): Promise<FollowupRowRecord | null> {
    const row = this.rows.get(id);
    // RLS: visible AND draft-only for patient/caregiver.
    if (!row || !this.canSee(row)) return null;
    if (
      (this.ctx?.role === 'patient' || this.ctx?.role === 'caregiver') &&
      row.status !== 'draft'
    ) {
      return null;
    }
    const updated: FollowupRowRecord = {
      ...row,
      ...Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)),
      updatedAt: this.clock.now().toISOString(),
    } as FollowupRowRecord;
    assertPatientUpdateAllowed(this.ctx?.role, row, updated);
    this.rows.set(id, updated);
    return { ...updated };
  }

  /**
   * Test helper: a raw UPDATE of arbitrary columns as the current session (what a
   * crafted SQL statement would do, bypassing the service). Applies the same RLS
   * visibility + V19 + V20 guards as the real database.
   */
  async rawUpdate(id: string, patch: Partial<FakeRow>): Promise<boolean> {
    const row = this.rows.get(id);
    if (!row || !this.canSee(row)) return false;
    const role = this.ctx?.role;
    if ((role === 'patient' || role === 'caregiver') && row.status !== 'draft') return false;
    const updated = { ...row, ...patch } as FakeRow;
    assertPatientUpdateAllowed(role, row, updated);
    assertDoctorUpdateAllowed(role, this.ctx?.userId, row, updated);
    this.rows.set(id, updated);
    return true;
  }

  async submitRow(id: string, submittedAt: string): Promise<FollowupRowRecord | null> {
    const row = this.rows.get(id);
    if (!row || !this.canSee(row)) return null;
    const role = this.ctx?.role;
    if ((role === 'patient' || role === 'caregiver') && row.status !== 'draft') return null;
    const updated: FollowupRowRecord = {
      ...row,
      status: 'pending',
      submittedAt,
      updatedAt: this.clock.now().toISOString(),
    };
    assertPatientUpdateAllowed(role, row, updated);
    this.rows.set(id, updated);
    return { ...updated };
  }

  async listRowsForPatient(patientId: string): Promise<FollowupRowRecord[]> {
    return [...this.rows.values()]
      .filter((r) => r.patientId === patientId && this.canSee(r))
      .sort((a, b) => (a.ppDate < b.ppDate ? 1 : -1))
      .map((r) => ({ ...r }));
  }

  // ── AttachmentRepository (WP 2.4) ──────────────────────────────────────────
  async insertAttachment(input: NewAttachmentInput): Promise<AttachmentRecord> {
    const rec: AttachmentRecord = {
      id: input.id,
      followUpRowId: input.followUpRowId,
      objectKey: input.objectKey,
      originalFilename: input.originalFilename,
      mimeType: input.mimeType,
      fileSizeBytes: input.fileSizeBytes,
      scanStatus: 'pending',
      uploadedBy: input.uploadedBy,
      createdAt: this.clock.now().toISOString(),
    };
    this.attachments.push(rec);
    return { ...rec };
  }

  async listAttachments(followUpRowId: string): Promise<AttachmentRecord[]> {
    // The row-visibility check happens in the service via findRowById; here we
    // just return this row's attachments newest-first.
    return this.attachments
      .filter((a) => a.followUpRowId === followUpRowId)
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
      .map((a) => ({ ...a }));
  }
}

/** Fake S3 port: records presign calls and tracks which objects "exist". */
export class FakeS3 implements S3Port {
  public existing = new Set<string>();
  public presigned: { objectKey: string; contentType: string; maxBytes: number }[] = [];

  async presignPut(
    objectKey: string,
    contentType: string,
    maxBytes: number
  ): Promise<PresignedUpload> {
    this.presigned.push({ objectKey, contentType, maxBytes });
    return {
      uploadUrl: `https://s3.test/${objectKey}?sig=fake`,
      expiresAt: '2026-01-01T00:15:00.000Z',
    };
  }

  public gets: { objectKey: string; contentType: string; filename: string; disposition: string }[] =
    [];
  async presignGet(objectKey: string, opts: PresignGetOptions): Promise<PresignedDownload> {
    this.gets.push({
      objectKey,
      contentType: opts.contentType,
      filename: opts.filename,
      disposition: opts.disposition,
    });
    return {
      url: `https://s3.test/${objectKey}?get=fake&ttl=${opts.ttlSeconds}`,
      expiresAt: '2026-01-01T00:05:00.000Z',
    };
  }
  /** Simulate the client having completed the PUT. */
  markUploaded(objectKey: string): void {
    this.existing.add(objectKey);
  }

  async objectExists(objectKey: string): Promise<boolean> {
    return this.existing.has(objectKey);
  }
}

/** Fake upload-intent cache (in-memory, no TTL enforcement). */
export class FakeUploadIntentCache implements UploadIntentCache {
  public store = new Map<string, UploadIntent>();
  async put(objectKey: string, intent: UploadIntent): Promise<void> {
    this.store.set(objectKey, intent);
  }
  async get(objectKey: string): Promise<UploadIntent | null> {
    return this.store.get(objectKey) ?? null;
  }
  async del(objectKey: string): Promise<void> {
    this.store.delete(objectKey);
  }
}

export const defaultConfig: FollowupConfig = {
  allowedMimeTypes: ['application/pdf', 'image/jpeg', 'image/png'],
  maxUploadBytes: 20 * 1024 * 1024,
  uploadIntentTtlSeconds: 1800,
};

/**
 * Fake reminder canceller (WP 4.2). Records each submit-cancellation call and
 * returns a configurable result so tests can assert cancel-on-submit.
 */
export class FakeReminderCanceller implements ReminderCanceller {
  public calls: { patientId: string; followUpRowId: string }[] = [];
  public result: ReminderCancellation = { milestoneId: null, cancelledCount: 0 };
  async cancelPendingForFollowup(
    patientId: string,
    followUpRowId: string
  ): Promise<ReminderCancellation> {
    this.calls.push({ patientId, followUpRowId });
    return this.result;
  }
}

/**
 * Fake system-card poster (WP 5.2). Records each FollowUpSubmitted card so tests
 * can assert the card is posted with the hospital name (DoD). Can be set to
 * throw to exercise the resilient (card-failure-doesn't-fail-submit) path.
 */
export class FakeSystemCardPoster implements SystemCardPoster {
  public cards: {
    patientId: string;
    followUpRowId: string;
    ppDate: string;
    engagementHospitalName: string;
  }[] = [];
  public failOnce = false;
  async postFollowUpSubmitted(input: {
    patientId: string;
    followUpRowId: string;
    ppDate: string;
    engagementHospitalName: string;
  }): Promise<void> {
    if (this.failOnce) {
      this.failOnce = false;
      throw new Error('card post failed');
    }
    this.cards.push(input);
  }
}

export interface FakeBundle {
  deps: FollowupDeps;
  audit: FakeAudit;
  db: FakeDb;
  hospital: FakeHospital;
  s3: FakeS3;
  uploadIntents: FakeUploadIntentCache;
  reminders: FakeReminderCanceller;
  systemCards: FakeSystemCardPoster;
  ids: FakeIds;
  clock: FixedClock;
}

export function makeBundle(now?: Date): FakeBundle {
  const clock = new FixedClock(now ?? new Date('2026-01-01T00:00:00.000Z'));
  const ids = new FakeIds();
  const db = new FakeDb(clock);
  const hospital = new FakeHospital();
  const s3 = new FakeS3();
  const uploadIntents = new FakeUploadIntentCache();
  const reminders = new FakeReminderCanceller();
  const systemCards = new FakeSystemCardPoster();
  const audit = new FakeAudit();
  const deps: FollowupDeps = {
    db,
    hospital,
    s3,
    uploadIntents,
    reminders,
    systemCards,
    clock,
    ids,
    logger: noopLogger,
    audit,
    config: { ...defaultConfig },
  };
  return { deps, audit, db, hospital, s3, uploadIntents, reminders, systemCards, ids, clock };
}
