/**
 * PostgreSQL adapter for the dose (doctor review) domain (node-postgres via the
 * shared `@postopcare/common` client). Replaces the not-wired stub.
 *
 * - Every statement is parameterized; column names are constants.
 * - The RLS session context is applied through the shared helper
 *   (`setRlsContext`) inside the transaction (conventions.md).
 * - The pool MUST connect as the least-privilege `postopcare_app` role; this is
 *   verified once, lazily ({@link assertNotPrivileged}).
 * - dose_changes / doctor_responses are append-only: INSERT + SELECT only (the
 *   V13 grants also withhold UPDATE/DELETE).
 * - Client-attributable DB errors (unique / FK / bad input) are surfaced as
 *   {@link DbConstraintError} (PHI-free) so the service can map them to 4xx.
 */
import {
  assertAccountActive,
  assertNotPrivileged,
  classifyPgError,
  classifyPgPermissionError,
  setRlsContext,
  withTransaction,
  type Pool,
  type PoolClient,
} from '@postopcare/common';
import { DOSE_KEYS, type DoseValues } from '../doses';
import type {
  DbPort,
  DoctorResponseRecord,
  DoseChangeRecord,
  DoseRepository,
  FollowupRowForReview,
  FollowupStatus,
  NewDoctorResponseInput,
  NewDoseChangeInput,
  SessionContext,
} from '../ports/db';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}
/** Verify (once) that the pool is not a superuser / BYPASSRLS role. */
function privilegeGuard(pool: Pool): () => Promise<void> {
  let check: Promise<void> | null = null;
  return async () => {
    check ??= assertNotPrivileged(pool).catch((err: unknown) => {
      check = null;
      throw err;
    });
    await check;
  };
}
/**
 * Run a write; re-throw client-attributable pg errors as DbConstraintError and
 * 42501 (guard trigger / RLS WITH CHECK) as DbPermissionError.
 */
async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw classifyPgError(err) ?? classifyPgPermissionError(err) ?? err;
  }
}
interface ReviewRowRow {
  id: string;
  patient_id: string;
  status: FollowupStatus;
  patient_reported_doses: DoseValues;
  doctor_prescribed_doses: DoseValues | null;
}
interface DoseChangeRow {
  id: string;
  follow_up_row_id: string;
  field_name: string;
  old_value: string | null;
  new_value: string;
  changed_by: string;
  changed_at: Date;
  reason: string | null;
}
const DOSE_CHANGE_COLUMNS = `id, follow_up_row_id, field_name, old_value, new_value,
  changed_by, changed_at, reason`;
function toDoseChange(r: DoseChangeRow): DoseChangeRecord {
  return {
    id: r.id,
    followUpRowId: r.follow_up_row_id,
    fieldName: r.field_name,
    oldValue: r.old_value,
    newValue: r.new_value,
    changedBy: r.changed_by,
    changedAt: r.changed_at.toISOString(),
    reason: r.reason,
  };
}
interface ResponseRow {
  id: string;
  follow_up_row_id: string;
  doctor_id: string;
  additional_tests: unknown[];
  additional_medications: string | null;
  clinical_notes: string | null;
  next_followup_interval_days: number | null;
  sent_at: Date;
}
const RESPONSE_COLUMNS = `id, follow_up_row_id, doctor_id, additional_tests,
  additional_medications, clinical_notes, next_followup_interval_days, sent_at`;
function toResponse(r: ResponseRow): DoctorResponseRecord {
  return {
    id: r.id,
    followUpRowId: r.follow_up_row_id,
    doctorId: r.doctor_id,
    additionalTests: r.additional_tests,
    additionalMedications: r.additional_medications,
    clinicalNotes: r.clinical_notes,
    nextFollowupIntervalDays: r.next_followup_interval_days,
    sentAt: r.sent_at.toISOString(),
  };
}
class PgDoseRepository implements DoseRepository {
  constructor(private readonly client: PoolClient) {}
  async setSessionContext(ctx: SessionContext): Promise<void> {
    await setRlsContext(this.client, {
      userId: ctx.userId,
      role: ctx.role,
      patientId: ctx.patientId ?? null,
    });
    // API-layer account gate (beside the V31 RLS gates).
    await assertAccountActive(this.client);
  }
  /**
   * FOR UPDATE serializes two concurrent reviews of one row: the second waits,
   * then sees status='reviewed' and is rejected by the service status guard.
   */
  async findRowForReview(id: string): Promise<FollowupRowForReview | null> {
    if (!isUuid(id)) return null;
    const { rows } = await this.client.query<ReviewRowRow>(
      `SELECT id, patient_id, status, patient_reported_doses, doctor_prescribed_doses
         FROM follow_up_rows WHERE id = $1 FOR UPDATE`,
      [id]
    );
    const r = rows[0];
    return r
      ? {
          id: r.id,
          patientId: r.patient_id,
          status: r.status,
          patientReportedDoses: r.patient_reported_doses,
          doctorPrescribedDoses: r.doctor_prescribed_doses,
        }
      : null;
  }
  async responseExists(followUpRowId: string): Promise<boolean> {
    if (!isUuid(followUpRowId)) return false;
    const { rows } = await this.client.query(
      'SELECT 1 FROM doctor_responses WHERE follow_up_row_id = $1',
      [followUpRowId]
    );
    return rows.length > 0;
  }
  async insertDoseChange(input: NewDoseChangeInput): Promise<DoseChangeRecord> {
    const { rows } = await guarded(() =>
      this.client.query<DoseChangeRow>(
        `INSERT INTO dose_changes
           (id, follow_up_row_id, field_name, old_value, new_value, changed_by, changed_at, reason)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         RETURNING ${DOSE_CHANGE_COLUMNS}`,
        [
          input.id,
          input.followUpRowId,
          input.fieldName,
          input.oldValue,
          input.newValue,
          input.changedBy,
          input.changedAt,
          input.reason,
        ]
      )
    );
    return toDoseChange(rows[0]);
  }
  async markReviewed(
    id: string,
    doctorPrescribedDoses: DoseValues,
    reviewedBy: string,
    reviewedAt: string
  ): Promise<void> {
    const res = await guarded(() =>
      this.client.query(
        `UPDATE follow_up_rows
            SET doctor_prescribed_doses = $2::jsonb, status = 'reviewed',
                reviewed_at = $3, reviewed_by = $4
          WHERE id = $1 AND status = 'pending'`,
        [id, JSON.stringify(doctorPrescribedDoses), reviewedAt, reviewedBy]
      )
    );
    if (res.rowCount !== 1) {
      // Fixed message (no values). Aborts the whole review transaction.
      throw new Error('Follow-up row could not be marked reviewed');
    }
  }
  async amendPrescription(id: string, doctorPrescribedDoses: DoseValues): Promise<void> {
    const res = await guarded(() =>
      this.client.query(
        `UPDATE follow_up_rows
            SET doctor_prescribed_doses = $2::jsonb
          WHERE id = $1 AND status = 'reviewed'`,
        [id, JSON.stringify(doctorPrescribedDoses)]
      )
    );
    if (res.rowCount !== 1) {
      // Fixed message (no values). Aborts the whole amendment transaction.
      throw new Error('Prescription could not be amended');
    }
  }
  async insertResponse(input: NewDoctorResponseInput): Promise<DoctorResponseRecord> {
    const { rows } = await guarded(() =>
      this.client.query<ResponseRow>(
        `INSERT INTO doctor_responses
           (id, follow_up_row_id, doctor_id, additional_tests, additional_medications,
            clinical_notes, next_followup_interval_days, sent_at)
         VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7,$8)
         RETURNING ${RESPONSE_COLUMNS}`,
        [
          input.id,
          input.followUpRowId,
          input.doctorId,
          JSON.stringify(input.additionalTests),
          input.additionalMedications,
          input.clinicalNotes,
          input.nextFollowupIntervalDays,
          input.sentAt,
        ]
      )
    );
    return toResponse(rows[0]);
  }
  /** Chronological, then canonical dose-key order (matches diffDoses order), then id. */
  async listDoseChanges(followUpRowId: string): Promise<DoseChangeRecord[]> {
    if (!isUuid(followUpRowId)) return [];
    const { rows } = await this.client.query<DoseChangeRow>(
      `SELECT ${DOSE_CHANGE_COLUMNS} FROM dose_changes
        WHERE follow_up_row_id = $1
        ORDER BY changed_at, array_position($2::text[], field_name), id`,
      [followUpRowId, [...DOSE_KEYS]]
    );
    return rows.map(toDoseChange);
  }
  async findResponse(followUpRowId: string): Promise<DoctorResponseRecord | null> {
    if (!isUuid(followUpRowId)) return null;
    const { rows } = await this.client.query<ResponseRow>(
      `SELECT ${RESPONSE_COLUMNS} FROM doctor_responses WHERE follow_up_row_id = $1`,
      [followUpRowId]
    );
    return rows[0] ? toResponse(rows[0]) : null;
  }
}
export function makePgDoseDbPort(pool: Pool): DbPort {
  const ensureNotPrivileged = privilegeGuard(pool);
  return {
    async transaction<T>(fn: (repo: DoseRepository) => Promise<T>) {
      await ensureNotPrivileged();
      return withTransaction(pool, (client) => fn(new PgDoseRepository(client)));
    },
  };
}
