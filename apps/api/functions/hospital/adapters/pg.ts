/**
 * PostgreSQL adapter for the hospital (picker / detail / affiliations) domain
 * (node-postgres via the shared `@postopcare/common` client). Replaces the
 * not-wired stub. Read-only.
 *
 * - Every statement is parameterized; column names are constants.
 * - The RLS session context is applied through the shared helper
 *   (`setRlsContext`) inside the transaction (conventions.md).
 * - The pool MUST connect as the least-privilege `postopcare_app` role; this is
 *   verified once, lazily ({@link assertNotPrivileged}).
 * - Name ordering uses COLLATE "C" (code-point order) to match the in-memory
 *   fake's JS string comparison.
 */
import {
  assertNotPrivileged,
  setRlsContext,
  withTransaction,
  type Pool,
  type PoolClient,
} from '@postopcare/common';
import type {
  AffiliationStatus,
  AffiliationView,
  DbPort,
  HospitalRepository,
  HospitalStatus,
  HospitalSummary,
  HospitalType,
  SessionContext,
} from '../ports/db';
const VIRTUAL_HOSPITAL_ID = '00000000-0000-0000-0000-000000000000';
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
const SUMMARY_COLUMNS = `h.id, h.hospital_code, h.hospital_name, h.hospital_type, h.city,
  h.logo_url, h.status`;
interface SummaryRow {
  id: string;
  hospital_code: string;
  hospital_name: string;
  hospital_type: HospitalType;
  city: string | null;
  logo_url: string | null;
  status: HospitalStatus;
}
function toSummary(r: SummaryRow): HospitalSummary {
  return {
    id: r.id,
    hospitalCode: r.hospital_code,
    hospitalName: r.hospital_name,
    hospitalType: r.hospital_type,
    city: r.city,
    logoUrl: r.logo_url,
    status: r.status,
  };
}
interface AffiliationRow {
  affiliation_id: string;
  hospital_id: string;
  hospital_name: string;
  hospital_code: string;
  role_at_hospital: string | null;
  is_primary: boolean;
  status: AffiliationStatus;
}
class PgHospitalRepository implements HospitalRepository {
  constructor(private readonly client: PoolClient) {}
  async setSessionContext(ctx: SessionContext): Promise<void> {
    await setRlsContext(this.client, {
      userId: ctx.userId,
      role: ctx.role,
      patientId: ctx.patientId ?? null,
    });
  }
  async getVirtualHospital(): Promise<HospitalSummary | null> {
    return this.getHospitalById(VIRTUAL_HOSPITAL_ID);
  }
  async getHospitalById(id: string): Promise<HospitalSummary | null> {
    if (!isUuid(id)) return null;
    const { rows } = await this.client.query<SummaryRow>(
      `SELECT ${SUMMARY_COLUMNS} FROM hospitals h WHERE h.id = $1`,
      [id]
    );
    return rows[0] ? toSummary(rows[0]) : null;
  }
  async listActiveAffiliatedHospitals(doctorId: string): Promise<HospitalSummary[]> {
    if (!isUuid(doctorId)) return [];
    const { rows } = await this.client.query<SummaryRow>(
      `SELECT ${SUMMARY_COLUMNS}
         FROM hospital_doctor_affiliations hda
         JOIN hospitals h ON h.id = hda.hospital_id
        WHERE hda.doctor_id = $1 AND hda.status = 'active'
          AND h.status = 'active' AND h.id <> $2
        ORDER BY h.hospital_name COLLATE "C", h.id`,
      [doctorId, VIRTUAL_HOSPITAL_ID]
    );
    return rows.map(toSummary);
  }
  async getPrimaryDoctorId(patientId: string): Promise<string | null> {
    if (!isUuid(patientId)) return null;
    const { rows } = await this.client.query<{ primary_doctor_id: string | null }>(
      'SELECT primary_doctor_id FROM patients WHERE id = $1',
      [patientId]
    );
    return rows[0]?.primary_doctor_id ?? null;
  }
  async isDoctorAssignedToPatient(doctorId: string, patientId: string): Promise<boolean> {
    if (!isUuid(doctorId) || !isUuid(patientId)) return false;
    const { rows } = await this.client.query(
      'SELECT 1 FROM doctor_patient_assignments WHERE doctor_id = $1 AND patient_id = $2',
      [doctorId, patientId]
    );
    return rows.length > 0;
  }
  async listDoctorAffiliations(doctorId: string): Promise<AffiliationView[]> {
    if (!isUuid(doctorId)) return [];
    const { rows } = await this.client.query<AffiliationRow>(
      `SELECT hda.id AS affiliation_id, h.id AS hospital_id, h.hospital_name, h.hospital_code,
              hda.role_at_hospital, hda.is_primary, hda.status
         FROM hospital_doctor_affiliations hda
         JOIN hospitals h ON h.id = hda.hospital_id
        WHERE hda.doctor_id = $1
        ORDER BY hda.is_primary DESC, h.hospital_name COLLATE "C", h.id`,
      [doctorId]
    );
    return rows.map((r) => ({
      affiliationId: r.affiliation_id,
      hospital: {
        id: r.hospital_id,
        hospitalName: r.hospital_name,
        hospitalCode: r.hospital_code,
      },
      roleAtHospital: r.role_at_hospital,
      isPrimary: r.is_primary,
      status: r.status,
    }));
  }
}
export function makePgHospitalDbPort(pool: Pool): DbPort {
  const ensureNotPrivileged = privilegeGuard(pool);
  return {
    async transaction<T>(fn: (repo: HospitalRepository) => Promise<T>) {
      await ensureNotPrivileged();
      return withTransaction(pool, (client) => fn(new PgHospitalRepository(client)));
    },
  };
}
