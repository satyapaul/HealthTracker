/**
 * PostgreSQL adapter for the admin domain (hospital registry, affiliations and
 * onboarding), node-postgres via `@postopcare/common`.
 *
 * - Parameterized SQL only; dynamic UPDATE column names come from constant maps.
 * - RLS context via `setRlsContext`; the pool MUST connect as `postopcare_app`
 *   (verified lazily).
 * - `users` / `auth_identities` are not readable or writable by the app role
 *   (V17): reads and writes of other users go through the admin-only SECURITY
 *   DEFINER functions of V28 / V29.
 * - DB errors are re-thrown as PHI-free DbConstraintError / DbPermissionError.
 */
import {
  assertNotPrivileged,
  classifyPgError,
  classifyPgPermissionError,
  setRlsContext,
  withTransaction,
  type Pool,
  type PoolClient,
} from '@postopcare/common';
import { ReviewStateError } from '../ports/db';
import type {
  AdminRepository,
  AffiliationRecord,
  AffiliationStatus,
  AffiliationUpdateInput,
  DbPort,
  DoctorAccountRecord,
  HospitalRecord,
  HospitalSearchQuery,
  HospitalStatus,
  HospitalType,
  HospitalUpdateInput,
  LinkPatientUserInput,
  NewAffiliationInput,
  NewDoctorUserInput,
  NewHospitalInput,
  ReviewDecision,
  ReviewQueueItem,
  ReviewQueueStatus,
  SessionContext,
  UserAccountRecord,
  UserRole,
} from '../ports/db';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}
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
async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw classifyPgError(err) ?? classifyPgPermissionError(err) ?? err;
  }
}
const HOSPITAL_COLUMNS = `id, hospital_code, hospital_name, hospital_type, address_line1,
  address_line2, city, state, country, postal_code, phone, website_url, logo_url, status,
  created_by, created_at, updated_at`;
interface HospitalRow {
  id: string;
  hospital_code: string;
  hospital_name: string;
  hospital_type: HospitalType;
  address_line1: string | null;
  address_line2: string | null;
  city: string | null;
  state: string | null;
  country: string | null;
  postal_code: string | null;
  phone: string | null;
  website_url: string | null;
  logo_url: string | null;
  status: HospitalStatus;
  created_by: string;
  created_at: Date;
  updated_at: Date;
}
function toHospital(r: HospitalRow): HospitalRecord {
  return {
    id: r.id,
    hospitalCode: r.hospital_code,
    hospitalName: r.hospital_name,
    hospitalType: r.hospital_type,
    addressLine1: r.address_line1,
    addressLine2: r.address_line2,
    city: r.city,
    state: r.state,
    country: r.country,
    postalCode: r.postal_code,
    phone: r.phone,
    websiteUrl: r.website_url,
    logoUrl: r.logo_url,
    status: r.status,
    createdBy: r.created_by,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}
/** Mutable hospital fields -> column (id and hospital_code are immutable, H-02). */
const HOSPITAL_UPDATE_COLUMNS: Record<keyof HospitalUpdateInput, string> = {
  hospitalName: 'hospital_name',
  hospitalType: 'hospital_type',
  addressLine1: 'address_line1',
  addressLine2: 'address_line2',
  city: 'city',
  state: 'state',
  country: 'country',
  postalCode: 'postal_code',
  phone: 'phone',
  websiteUrl: 'website_url',
  logoUrl: 'logo_url',
};
const AFFILIATION_COLUMNS = `id, doctor_id, hospital_id, role_at_hospital, is_primary, status,
  granted_by, granted_at`;
interface AffiliationRow {
  id: string;
  doctor_id: string;
  hospital_id: string;
  role_at_hospital: string | null;
  is_primary: boolean;
  status: AffiliationStatus;
  granted_by: string;
  granted_at: Date;
}
function toAffiliation(r: AffiliationRow): AffiliationRecord {
  return {
    id: r.id,
    doctorId: r.doctor_id,
    hospitalId: r.hospital_id,
    roleAtHospital: r.role_at_hospital,
    isPrimary: r.is_primary,
    status: r.status,
    grantedBy: r.granted_by,
    grantedAt: r.granted_at.toISOString(),
  };
}
interface UserRow {
  id: string;
  role: UserRole;
  display_name: string;
  email: string | null;
  phone_number: string | null;
  status: string;
  linked_patient_id: string | null;
}
function toUser(r: UserRow): UserAccountRecord {
  return {
    id: r.id,
    role: r.role,
    displayName: r.display_name,
    email: r.email,
    phoneNumber: r.phone_number,
    status: r.status,
    linkedPatientId: r.linked_patient_id,
  };
}
interface QueueRow {
  user_id: string;
  role: UserRole;
  status: string;
  display_name: string;
  phone_number: string | null;
  created_at: Date;
  last_reason: string | null;
  patient_id: string | null;
  patient_name: string | null;
  patient_max_id: string | null;
  patient_age_years: string | null;
  patient_sex: string | null;
  patient_date_of_operation: Date | string | null;
  patient_diagnosis: string | null;
  patient_histopathology: string | null;
  patient_anastomosis_type: string | null;
  patient_procedure_hospital_id: string | null;
  hospital_id: string | null;
  hospital_name: string | null;
  role_at_hospital: string | null;
  possible_duplicate: boolean;
}

/** DATE columns come back as local-midnight Dates; format without a tz shift. */
function dateOnly(value: Date | string | null): string | null {
  if (value === null) return null;
  if (typeof value === 'string') return value.slice(0, 10);
  const mm = String(value.getMonth() + 1).padStart(2, '0');
  const dd = String(value.getDate()).padStart(2, '0');
  return `${value.getFullYear()}-${mm}-${dd}`;
}

function toQueueItem(r: QueueRow): ReviewQueueItem {
  return {
    userId: r.user_id,
    role: r.role,
    status: r.status,
    displayName: r.display_name,
    phoneNumber: r.phone_number,
    createdAt: r.created_at.toISOString(),
    lastReason: r.last_reason,
    patient:
      r.role === 'patient' && r.patient_id
        ? {
            id: r.patient_id,
            name: r.patient_name ?? '',
            maxId: r.patient_max_id ?? '',
            ageYears: r.patient_age_years === null ? null : Number(r.patient_age_years),
            sex: r.patient_sex,
            dateOfOperation: dateOnly(r.patient_date_of_operation),
            diagnosis: r.patient_diagnosis,
            histopathology: r.patient_histopathology,
            anastomosisType: r.patient_anastomosis_type,
            procedureHospitalId: r.patient_procedure_hospital_id,
          }
        : null,
    doctor:
      r.role === 'doctor' && r.hospital_id
        ? {
            hospitalId: r.hospital_id,
            hospitalName: r.hospital_name ?? '',
            roleAtHospital: r.role_at_hospital,
          }
        : null,
    possibleDuplicate: r.possible_duplicate,
  };
}

class PgAdminRepository implements AdminRepository {
  constructor(private readonly client: PoolClient) {}
  async setSessionContext(ctx: SessionContext): Promise<void> {
    await setRlsContext(this.client, {
      userId: ctx.userId,
      role: ctx.role,
      patientId: ctx.patientId ?? null,
    });
  }
  // ── Hospitals ──────────────────────────────────────────────────────────────
  async getHospitalById(id: string): Promise<HospitalRecord | null> {
    if (!isUuid(id)) return null;
    const { rows } = await this.client.query<HospitalRow>(
      `SELECT ${HOSPITAL_COLUMNS} FROM hospitals WHERE id = $1`,
      [id]
    );
    return rows[0] ? toHospital(rows[0]) : null;
  }
  async getHospitalByCode(code: string): Promise<HospitalRecord | null> {
    const { rows } = await this.client.query<HospitalRow>(
      `SELECT ${HOSPITAL_COLUMNS} FROM hospitals WHERE upper(hospital_code) = upper($1)`,
      [code]
    );
    return rows[0] ? toHospital(rows[0]) : null;
  }
  async createHospital(input: NewHospitalInput): Promise<HospitalRecord> {
    const { rows } = await guarded(() =>
      this.client.query<HospitalRow>(
        `INSERT INTO hospitals
           (id, hospital_code, hospital_name, hospital_type, address_line1, address_line2,
            city, state, country, postal_code, phone, website_url, logo_url, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         RETURNING ${HOSPITAL_COLUMNS}`,
        [
          input.id,
          input.hospitalCode,
          input.hospitalName,
          input.hospitalType,
          input.addressLine1 ?? null,
          input.addressLine2 ?? null,
          input.city ?? null,
          input.state ?? null,
          input.country ?? null,
          input.postalCode ?? null,
          input.phone ?? null,
          input.websiteUrl ?? null,
          input.logoUrl ?? null,
          input.createdBy,
        ]
      )
    );
    return toHospital(rows[0]);
  }
  async updateHospital(id: string, input: HospitalUpdateInput): Promise<HospitalRecord | null> {
    if (!isUuid(id)) return null;
    const sets: string[] = [];
    const params: unknown[] = [id];
    for (const key of Object.keys(HOSPITAL_UPDATE_COLUMNS) as (keyof HospitalUpdateInput)[]) {
      if (input[key] === undefined) continue;
      params.push(input[key]);
      sets.push(`${HOSPITAL_UPDATE_COLUMNS[key]} = $${params.length}`);
    }
    if (sets.length === 0) return this.getHospitalById(id);
    const { rows } = await guarded(() =>
      this.client.query<HospitalRow>(
        `UPDATE hospitals SET ${sets.join(', ')} WHERE id = $1 RETURNING ${HOSPITAL_COLUMNS}`,
        params
      )
    );
    return rows[0] ? toHospital(rows[0]) : null;
  }
  async setHospitalStatus(id: string, status: HospitalStatus): Promise<HospitalRecord | null> {
    if (!isUuid(id)) return null;
    const { rows } = await guarded(() =>
      this.client.query<HospitalRow>(
        `UPDATE hospitals SET status = $2 WHERE id = $1 RETURNING ${HOSPITAL_COLUMNS}`,
        [id, status]
      )
    );
    return rows[0] ? toHospital(rows[0]) : null;
  }
  async searchHospitals(q: HospitalSearchQuery): Promise<HospitalRecord[]> {
    const where: string[] = [];
    const params: unknown[] = [];
    if (q.search) {
      params.push(`%${q.search.replace(/[\\%_]/g, '\\$&')}%`);
      where.push(
        `(hospital_name ILIKE $${params.length} OR hospital_code ILIKE $${params.length}
          OR city ILIKE $${params.length})`
      );
    }
    if (q.type) {
      params.push(q.type);
      where.push(`hospital_type = $${params.length}`);
    }
    if (q.status) {
      params.push(q.status);
      where.push(`status = $${params.length}`);
    }
    params.push(q.limit, q.offset);
    const { rows } = await this.client.query<HospitalRow>(
      `SELECT ${HOSPITAL_COLUMNS} FROM hospitals
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY hospital_name COLLATE "C", id
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    return rows.map(toHospital);
  }
  // ── Affiliations ─────────────────────────────────────────────────────────────
  async getUserRole(userId: string): Promise<UserRole | null> {
    if (!isUuid(userId)) return null;
    const { rows } = await this.client.query<{ role: UserRole | null }>(
      'SELECT admin_get_user_role($1) AS role',
      [userId]
    );
    return rows[0]?.role ?? null;
  }
  async findAffiliation(doctorId: string, hospitalId: string): Promise<AffiliationRecord | null> {
    if (!isUuid(doctorId) || !isUuid(hospitalId)) return null;
    const { rows } = await this.client.query<AffiliationRow>(
      `SELECT ${AFFILIATION_COLUMNS} FROM hospital_doctor_affiliations
        WHERE doctor_id = $1 AND hospital_id = $2`,
      [doctorId, hospitalId]
    );
    return rows[0] ? toAffiliation(rows[0]) : null;
  }
  async getAffiliationById(id: string): Promise<AffiliationRecord | null> {
    if (!isUuid(id)) return null;
    const { rows } = await this.client.query<AffiliationRow>(
      `SELECT ${AFFILIATION_COLUMNS} FROM hospital_doctor_affiliations WHERE id = $1`,
      [id]
    );
    return rows[0] ? toAffiliation(rows[0]) : null;
  }
  async hasPrimaryAffiliation(doctorId: string): Promise<boolean> {
    if (!isUuid(doctorId)) return false;
    const { rows } = await this.client.query(
      `SELECT 1 FROM hospital_doctor_affiliations
        WHERE doctor_id = $1 AND is_primary = TRUE AND status = 'active'`,
      [doctorId]
    );
    return rows.length > 0;
  }
  async addAffiliation(input: NewAffiliationInput): Promise<AffiliationRecord> {
    const { rows } = await guarded(() =>
      this.client.query<AffiliationRow>(
        `INSERT INTO hospital_doctor_affiliations
           (id, doctor_id, hospital_id, role_at_hospital, is_primary, granted_by)
         VALUES ($1,$2,$3,$4,$5,$6)
         RETURNING ${AFFILIATION_COLUMNS}`,
        [
          input.id,
          input.doctorId,
          input.hospitalId,
          input.roleAtHospital,
          input.isPrimary,
          input.grantedBy,
        ]
      )
    );
    return toAffiliation(rows[0]);
  }
  async updateAffiliation(
    id: string,
    input: AffiliationUpdateInput
  ): Promise<AffiliationRecord | null> {
    if (!isUuid(id)) return null;
    const sets: string[] = [];
    const params: unknown[] = [id];
    const columns: [keyof AffiliationUpdateInput, string][] = [
      ['roleAtHospital', 'role_at_hospital'],
      ['isPrimary', 'is_primary'],
      ['status', 'status'],
    ];
    for (const [key, column] of columns) {
      if (input[key] === undefined) continue;
      params.push(input[key]);
      sets.push(`${column} = $${params.length}`);
    }
    if (sets.length === 0) return this.getAffiliationById(id);
    const { rows } = await guarded(() =>
      this.client.query<AffiliationRow>(
        `UPDATE hospital_doctor_affiliations SET ${sets.join(', ')}
          WHERE id = $1 RETURNING ${AFFILIATION_COLUMNS}`,
        params
      )
    );
    return rows[0] ? toAffiliation(rows[0]) : null;
  }
  // ── Onboarding (V28 / V29 definer functions) ─────────────────────────────────
  async listDoctors(): Promise<DoctorAccountRecord[]> {
    const { rows } = await guarded(() =>
      this.client.query<{
        id: string;
        display_name: string;
        email: string | null;
        phone_number: string | null;
        status: string;
        created_at: Date;
      }>(
        'SELECT id, display_name, email, phone_number, status, created_at FROM admin_list_doctors()'
      )
    );
    return rows.map((r) => ({
      id: r.id,
      displayName: r.display_name,
      email: r.email,
      phoneNumber: r.phone_number,
      status: r.status,
      createdAt: r.created_at.toISOString(),
    }));
  }
  async createDoctorUser(input: NewDoctorUserInput): Promise<UserAccountRecord> {
    const { rows } = await guarded(() =>
      this.client.query<UserRow>(
        `SELECT id, role, display_name, email, phone_number, status, linked_patient_id
           FROM admin_create_user($1, 'doctor'::user_role, $2, $3::citext, $4)`,
        [input.id, input.displayName, input.email, input.phoneNumber]
      )
    );
    return toUser(rows[0]);
  }
  async getPatientName(patientId: string): Promise<string | null> {
    if (!isUuid(patientId)) return null;
    const { rows } = await this.client.query<{ name: string }>(
      'SELECT name FROM patients WHERE id = $1',
      [patientId]
    );
    return rows[0]?.name ?? null;
  }
  async linkPatientUser(input: LinkPatientUserInput): Promise<UserAccountRecord> {
    const { rows } = await guarded(() =>
      this.client.query<UserRow>(
        `SELECT id, role, display_name, email, phone_number, status, linked_patient_id
           FROM admin_link_patient_user($1, $2, $3, $4)`,
        [input.userId, input.patientId, input.displayName, input.phoneNumber]
      )
    );
    return toUser(rows[0]);
  }
  async listReviewQueue(status: ReviewQueueStatus): Promise<ReviewQueueItem[]> {
    const { rows } = await guarded(() =>
      this.client.query<QueueRow>('SELECT * FROM admin_list_review_queue($1::user_status)', [
        status,
      ])
    );
    return rows.map(toQueueItem);
  }

  async reviewUser(
    userId: string,
    decision: ReviewDecision,
    reason: string | null
  ): Promise<string> {
    try {
      const { rows } = await this.client.query<{ s: string }>(
        'SELECT admin_review_user($1, $2, $3) AS s',
        [userId, decision, reason]
      );
      return rows[0].s;
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      if (code === 'P0002') throw new ReviewStateError('not_found');
      if (code === '55000') throw new ReviewStateError('not_pending');
      throw classifyPgError(err) ?? classifyPgPermissionError(err) ?? err;
    }
  }

  async assignDoctor(doctorId: string, patientId: string): Promise<void> {
    await guarded(() =>
      this.client.query('SELECT admin_assign_doctor($1, $2)', [doctorId, patientId])
    );
  }
}
export function makePgAdminDbPort(pool: Pool): DbPort {
  const ensureNotPrivileged = privilegeGuard(pool);
  return {
    async transaction<T>(fn: (repo: AdminRepository) => Promise<T>) {
      await ensureNotPrivileged();
      return withTransaction(pool, (client) => fn(new PgAdminRepository(client)));
    },
  };
}
