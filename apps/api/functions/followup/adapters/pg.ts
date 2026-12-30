/**
 * PostgreSQL adapters for the followup domain (node-postgres via the shared
 * `@postopcare/common` client): the follow-up row + attachment repository and
 * the hospital lookup. Replace the not-wired stubs.
 *
 * - Every statement is parameterized; column names come from constant maps,
 *   never from caller input.
 * - The RLS session context is applied through the shared helper
 *   (`setRlsContext`) inside the transaction (conventions.md).
 * - The pool MUST connect as the least-privilege `postopcare_app` role; this is
 *   verified once, lazily ({@link assertNotPrivileged}).
 * - Client-attributable DB errors (unique / FK / bad input) are surfaced as
 *   {@link DbConstraintError} (PHI-free) so services can map them to 4xx.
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
import type {
  AttachmentRecord,
  AttachmentRepository,
  DbPort,
  FollowupRepository,
  FollowupRowRecord,
  FollowupRowUpdateInput,
  NewAttachmentInput,
  NewFollowupRowInput,
  ScanStatus,
  SessionContext,
} from '../ports/db';
import type { HospitalLookup } from '../ports/hospital';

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

/** DATE is read as text to avoid timezone shifts. */
const ROW_COLUMNS = `r.id, r.patient_id, to_char(r.pp_date, 'YYYY-MM-DD') AS pp_date, r.status,
  r.lab_values, r.drug_levels, r.patient_reported_doses, r.doctor_prescribed_doses,
  r.weight_kg, r.notes, r.engagement_hospital_id, r.engagement_hospital_name,
  r.submitted_at, r.reviewed_at, r.reviewed_by, r.created_at, r.updated_at`;

interface RowRow {
  id: string;
  patient_id: string;
  pp_date: string;
  status: FollowupRowRecord['status'];
  lab_values: FollowupRowRecord['labValues'];
  drug_levels: FollowupRowRecord['drugLevels'];
  patient_reported_doses: FollowupRowRecord['patientReportedDoses'];
  doctor_prescribed_doses: FollowupRowRecord['doctorPrescribedDoses'];
  weight_kg: string | null; // NUMERIC arrives as text
  notes: string | null;
  engagement_hospital_id: string;
  engagement_hospital_name: string;
  submitted_at: Date | null;
  reviewed_at: Date | null;
  reviewed_by: string | null;
  created_at: Date;
  updated_at: Date;
}

function toRow(r: RowRow): FollowupRowRecord {
  return {
    id: r.id,
    patientId: r.patient_id,
    ppDate: r.pp_date,
    status: r.status,
    labValues: r.lab_values,
    drugLevels: r.drug_levels,
    patientReportedDoses: r.patient_reported_doses,
    doctorPrescribedDoses: r.doctor_prescribed_doses,
    weightKg: r.weight_kg === null ? null : Number(r.weight_kg),
    notes: r.notes,
    engagementHospitalId: r.engagement_hospital_id,
    engagementHospitalName: r.engagement_hospital_name,
    submittedAt: r.submitted_at ? r.submitted_at.toISOString() : null,
    reviewedAt: r.reviewed_at ? r.reviewed_at.toISOString() : null,
    reviewedBy: r.reviewed_by,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

interface AttachmentRow {
  id: string;
  follow_up_row_id: string;
  object_key: string;
  original_filename: string;
  mime_type: string;
  file_size_bytes: string | null; // BIGINT arrives as text
  scan_status: ScanStatus;
  uploaded_by: string | null;
  created_at: Date;
}
const ATTACHMENT_COLUMNS = `id, follow_up_row_id, object_key, original_filename, mime_type,
  file_size_bytes, scan_status, uploaded_by, created_at`;

function toAttachment(r: AttachmentRow): AttachmentRecord {
  return {
    id: r.id,
    followUpRowId: r.follow_up_row_id,
    objectKey: r.object_key,
    originalFilename: r.original_filename,
    mimeType: r.mime_type,
    fileSizeBytes: r.file_size_bytes === null ? null : Number(r.file_size_bytes),
    scanStatus: r.scan_status,
    uploadedBy: r.uploaded_by,
    createdAt: r.created_at.toISOString(),
  };
}

/** Constant field -> column map for draft updates (never built from input). */
const UPDATE_COLUMNS: ReadonlyArray<[keyof FollowupRowUpdateInput, string, boolean]> = [
  ['ppDate', 'pp_date', false],
  ['labValues', 'lab_values', true],
  ['drugLevels', 'drug_levels', true],
  ['patientReportedDoses', 'patient_reported_doses', true],
  ['weightKg', 'weight_kg', false],
  ['notes', 'notes', false],
  ['engagementHospitalId', 'engagement_hospital_id', false],
  ['engagementHospitalName', 'engagement_hospital_name', false],
];

/** Run a write; re-throw client-attributable pg errors as DbConstraintError. */
async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw classifyPgError(err) ?? classifyPgPermissionError(err) ?? err;
  }
}

class PgFollowupRepository implements FollowupRepository, AttachmentRepository {
  constructor(private readonly client: PoolClient) {}

  async setSessionContext(ctx: SessionContext): Promise<void> {
    await setRlsContext(this.client, {
      userId: ctx.userId,
      role: ctx.role,
      patientId: ctx.patientId ?? null,
    });
    // API-layer account gate (beside the V31 RLS gates): pending/rejected users
    // get a clear 403 instead of silently empty results.
    await assertAccountActive(this.client);
  }

  async createRow(input: NewFollowupRowInput): Promise<FollowupRowRecord> {
    const { rows } = await guarded(() =>
      this.client.query<RowRow>(
        `INSERT INTO follow_up_rows AS r (
           id, patient_id, pp_date, lab_values, drug_levels, patient_reported_doses,
           weight_kg, notes, engagement_hospital_id, engagement_hospital_name)
         VALUES ($1,$2,$3::date,$4::jsonb,$5::jsonb,$6::jsonb,$7,$8,$9,$10)
         RETURNING ${ROW_COLUMNS}`,
        [
          input.id,
          input.patientId,
          input.ppDate,
          JSON.stringify(input.labValues),
          JSON.stringify(input.drugLevels),
          JSON.stringify(input.patientReportedDoses),
          input.weightKg,
          input.notes,
          input.engagementHospitalId,
          input.engagementHospitalName,
        ]
      )
    );
    return toRow(rows[0]);
  }

  async findRowById(id: string): Promise<FollowupRowRecord | null> {
    if (!isUuid(id)) return null;
    const { rows } = await this.client.query<RowRow>(
      `SELECT ${ROW_COLUMNS} FROM follow_up_rows r WHERE r.id = $1`,
      [id]
    );
    return rows[0] ? toRow(rows[0]) : null;
  }

  async existsForDate(patientId: string, ppDate: string): Promise<boolean> {
    if (!isUuid(patientId)) return false;
    const { rows } = await guarded(() =>
      this.client.query(
        'SELECT 1 FROM follow_up_rows WHERE patient_id = $1 AND pp_date = $2::date',
        [patientId, ppDate]
      )
    );
    return rows.length > 0;
  }

  async updateRow(id: string, input: FollowupRowUpdateInput): Promise<FollowupRowRecord | null> {
    if (!isUuid(id)) return null;
    const sets: string[] = [];
    const params: unknown[] = [id];
    for (const [key, column, isJson] of UPDATE_COLUMNS) {
      const value = input[key];
      if (value === undefined) continue;
      params.push(isJson ? JSON.stringify(value) : value);
      const p = `$${params.length}`;
      sets.push(
        isJson
          ? `${column} = ${p}::jsonb`
          : column === 'pp_date'
            ? `${column} = ${p}::date`
            : `${column} = ${p}`
      );
    }
    if (sets.length === 0) return this.findRowById(id);
    // Only a draft is editable; the V5 RLS USING clause also enforces this, the
    // explicit predicate keeps the intent visible for admin sessions too.
    const { rows } = await guarded(() =>
      this.client.query<RowRow>(
        `UPDATE follow_up_rows AS r SET ${sets.join(', ')}
          WHERE r.id = $1 AND r.status = 'draft' RETURNING ${ROW_COLUMNS}`,
        params
      )
    );
    return rows[0] ? toRow(rows[0]) : null;
  }

  async submitRow(id: string, submittedAt: string): Promise<FollowupRowRecord | null> {
    if (!isUuid(id)) return null;
    const { rows } = await guarded(() =>
      this.client.query<RowRow>(
        `UPDATE follow_up_rows AS r SET status = 'pending', submitted_at = $2::timestamptz
          WHERE r.id = $1 AND r.status = 'draft' RETURNING ${ROW_COLUMNS}`,
        [id, submittedAt]
      )
    );
    return rows[0] ? toRow(rows[0]) : null;
  }

  async listRowsForPatient(patientId: string): Promise<FollowupRowRecord[]> {
    if (!patientId || !isUuid(patientId)) return [];
    const { rows } = await this.client.query<RowRow>(
      `SELECT ${ROW_COLUMNS} FROM follow_up_rows r
        WHERE r.patient_id = $1 ORDER BY r.pp_date DESC, r.id`,
      [patientId]
    );
    return rows.map(toRow);
  }

  async insertAttachment(input: NewAttachmentInput): Promise<AttachmentRecord> {
    const { rows } = await guarded(() =>
      this.client.query<AttachmentRow>(
        `INSERT INTO attachments (
           id, follow_up_row_id, object_key, original_filename, mime_type,
           file_size_bytes, uploaded_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         RETURNING ${ATTACHMENT_COLUMNS}`,
        [
          input.id,
          input.followUpRowId,
          input.objectKey,
          input.originalFilename,
          input.mimeType,
          input.fileSizeBytes,
          input.uploadedBy,
        ]
      )
    );
    return toAttachment(rows[0]);
  }

  async listAttachments(followUpRowId: string): Promise<AttachmentRecord[]> {
    if (!isUuid(followUpRowId)) return [];
    const { rows } = await this.client.query<AttachmentRow>(
      `SELECT ${ATTACHMENT_COLUMNS} FROM attachments
        WHERE follow_up_row_id = $1 ORDER BY created_at DESC, id`,
      [followUpRowId]
    );
    return rows.map(toAttachment);
  }
}

/** Build the followup DbPort over a pool that connects as the app role. */
export function makePgFollowupDbPort(pool: Pool): DbPort {
  const ensureNotPrivileged = privilegeGuard(pool);
  return {
    async transaction<T>(fn: (repo: FollowupRepository & AttachmentRepository) => Promise<T>) {
      await ensureNotPrivileged();
      return withTransaction(pool, (client) => fn(new PgFollowupRepository(client)));
    },
  };
}

/**
 * HospitalLookup over Postgres. Each call runs in its own short transaction;
 * when a session context is passed it is applied via the shared helper so the
 * patient/doctor RLS policies (patients, hospital_doctor_affiliations) apply.
 * Without a context the reads are fail-closed by RLS (only `hospitals`, which is
 * readable by all roles, returns data).
 */
export function makePgHospitalLookup(pool: Pool): HospitalLookup {
  const ensureNotPrivileged = privilegeGuard(pool);
  async function inTx<T>(
    ctx: SessionContext | undefined,
    fn: (client: PoolClient) => Promise<T>
  ): Promise<T> {
    await ensureNotPrivileged();
    return withTransaction(pool, async (client) => {
      if (ctx) {
        await setRlsContext(client, {
          userId: ctx.userId,
          role: ctx.role,
          patientId: ctx.patientId ?? null,
        });
      }
      return fn(client);
    });
  }
  return {
    async getHospital(hospitalId, ctx) {
      if (!isUuid(hospitalId)) return null;
      return inTx(ctx, async (client) => {
        const { rows } = await client.query<{ id: string; name: string; is_active: boolean }>(
          `SELECT id, hospital_name AS name, (status = 'active') AS is_active
             FROM hospitals WHERE id = $1`,
          [hospitalId]
        );
        const r = rows[0];
        return r ? { id: r.id, name: r.name, isActive: r.is_active } : null;
      });
    },
    async getPrimaryDoctorId(patientId, ctx) {
      if (!isUuid(patientId)) return null;
      return inTx(ctx, async (client) => {
        const { rows } = await client.query<{ primary_doctor_id: string | null }>(
          'SELECT primary_doctor_id FROM patients WHERE id = $1',
          [patientId]
        );
        return rows[0]?.primary_doctor_id ?? null;
      });
    },
    async hasActiveAffiliation(doctorId, hospitalId, ctx) {
      if (!isUuid(doctorId) || !isUuid(hospitalId)) return false;
      return inTx(ctx, async (client) => {
        const { rows } = await client.query(
          `SELECT 1 FROM hospital_doctor_affiliations
            WHERE doctor_id = $1 AND hospital_id = $2 AND status = 'active'`,
          [doctorId, hospitalId]
        );
        return rows.length > 0;
      });
    },
  };
}
