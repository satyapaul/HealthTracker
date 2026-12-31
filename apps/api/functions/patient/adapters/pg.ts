/**
 * PostgreSQL adapter for the patient DbPort (node-postgres via the shared
 * `@postopcare/common` client). Replaces the not-wired stub.
 *
 * - Every statement is parameterized; column names come from constant maps,
 *   never from caller input.
 * - The RLS session context is applied through the shared helper
 *   (`setRlsContext`) inside the transaction (conventions.md).
 * - The pool MUST connect as the least-privilege `postopcare_app` role; this is
 *   verified once, lazily ({@link assertNotPrivileged}).
 * - Client-attributable DB errors (unique / FK / bad input) are surfaced as
 *   {@link DbConstraintError}, and permission failures (42501, e.g. the V18
 *   admin-only column guard) as DbPermissionError (both PHI-free) so the
 *   service can map them to 4xx.
 */
import {
  assertAccountActive,
  assertNotPrivileged,
  getAccountStatus,
  classifyPgError,
  classifyPgPermissionError,
  setRlsContext,
  withTransaction,
  type Pool,
  type PoolClient,
} from '@postopcare/common';
import type {
  CareTeamMember,
  DashboardPatientRecord,
  DbPort,
  NewPatientInput,
  PatientRecord,
  PatientRepository,
  PatientUpdateInput,
  ReminderPreferences,
  SessionContext,
} from '../ports/db';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

/** Explicit column list; DATE is read as text to avoid timezone shifts. */
const PATIENT_COLUMNS = `p.id, p.name, p.age_years, p.sex, p.max_id, p.photo_url,
  to_char(p.date_of_operation, 'YYYY-MM-DD') AS date_of_operation,
  p.diagnosis, p.histopathology, p.anastomosis_type, p.contact_email,
  p.phone_number, p.whatsapp_number, p.reminder_preferences, p.reminder_opt_out,
  p.procedure_hospital_id, p.default_followup_hospital_id, p.primary_doctor_id,
  p.created_at, p.updated_at`;

interface PatientRow {
  id: string;
  name: string;
  age_years: string | null; // NUMERIC arrives as text
  sex: string | null;
  max_id: string;
  photo_url: string | null;
  date_of_operation: string | null;
  diagnosis: string | null;
  histopathology: string | null;
  anastomosis_type: string | null;
  contact_email: string | null;
  phone_number: string | null;
  whatsapp_number: string | null;
  reminder_preferences: {
    sms_enabled?: boolean;
    whatsapp_enabled?: boolean;
    timezone?: string;
  } | null;
  reminder_opt_out: boolean;
  procedure_hospital_id: string | null;
  default_followup_hospital_id: string | null;
  primary_doctor_id: string | null;
  created_at: Date;
  updated_at: Date;
}

const DEFAULT_PREFS: ReminderPreferences = {
  smsEnabled: true,
  whatsappEnabled: true,
  timezone: 'Asia/Kolkata',
};

/** The column stores snake_case keys; the API/record uses camelCase. */
function prefsFromDb(raw: PatientRow['reminder_preferences']): ReminderPreferences {
  return {
    smsEnabled: raw?.sms_enabled ?? DEFAULT_PREFS.smsEnabled,
    whatsappEnabled: raw?.whatsapp_enabled ?? DEFAULT_PREFS.whatsappEnabled,
    timezone: raw?.timezone ?? DEFAULT_PREFS.timezone,
  };
}
function prefsToDbJson(prefs: ReminderPreferences | null | undefined): string {
  const p = prefs ?? DEFAULT_PREFS;
  return JSON.stringify({
    sms_enabled: p.smsEnabled,
    whatsapp_enabled: p.whatsappEnabled,
    timezone: p.timezone,
  });
}

function toPatient(r: PatientRow): PatientRecord {
  return {
    id: r.id,
    name: r.name,
    ageYears: r.age_years === null ? null : Number(r.age_years),
    sex: r.sex as PatientRecord['sex'],
    maxId: r.max_id,
    photoUrl: r.photo_url,
    dateOfOperation: r.date_of_operation,
    diagnosis: r.diagnosis,
    histopathology: r.histopathology,
    anastomosisType: r.anastomosis_type,
    contactEmail: r.contact_email,
    phoneNumber: r.phone_number,
    whatsappNumber: r.whatsapp_number,
    reminderPreferences: prefsFromDb(r.reminder_preferences),
    reminderOptOut: r.reminder_opt_out,
    procedureHospitalId: r.procedure_hospital_id,
    defaultFollowupHospitalId: r.default_followup_hospital_id,
    primaryDoctorId: r.primary_doctor_id,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

/** Constant field -> column map for updates (never built from caller input). */
const UPDATE_COLUMNS: ReadonlyArray<[keyof PatientUpdateInput, string]> = [
  ['name', 'name'],
  ['maxId', 'max_id'],
  ['ageYears', 'age_years'],
  ['sex', 'sex'],
  ['photoUrl', 'photo_url'],
  ['dateOfOperation', 'date_of_operation'],
  ['diagnosis', 'diagnosis'],
  ['histopathology', 'histopathology'],
  ['anastomosisType', 'anastomosis_type'],
  ['contactEmail', 'contact_email'],
  ['phoneNumber', 'phone_number'],
  ['whatsappNumber', 'whatsapp_number'],
  ['reminderPreferences', 'reminder_preferences'],
  ['reminderOptOut', 'reminder_opt_out'],
  ['procedureHospitalId', 'procedure_hospital_id'],
  ['defaultFollowupHospitalId', 'default_followup_hospital_id'],
  ['primaryDoctorId', 'primary_doctor_id'],
];

/** Run a write; re-throw client-attributable pg errors as DbConstraintError. */
async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw classifyPgError(err) ?? classifyPgPermissionError(err) ?? err;
  }
}

class PgPatientRepository implements PatientRepository {
  constructor(private readonly client: PoolClient) {}

  async setSessionContext(ctx: SessionContext): Promise<void> {
    await setRlsContext(this.client, {
      userId: ctx.userId,
      role: ctx.role,
      patientId: ctx.patientId ?? null,
    });
  }

  async getAccountStatus(): Promise<string | null> {
    return getAccountStatus(this.client);
  }

  async assertAccountActive(): Promise<void> {
    await assertAccountActive(this.client);
  }

  async createPatient(input: NewPatientInput): Promise<PatientRecord> {
    const { rows } = await guarded(() =>
      this.client.query<PatientRow>(
        `INSERT INTO patients AS p (
           id, name, age_years, sex, max_id, photo_url, date_of_operation, diagnosis,
           histopathology, anastomosis_type, contact_email, phone_number, whatsapp_number,
           reminder_preferences, reminder_opt_out, procedure_hospital_id,
           default_followup_hospital_id, primary_doctor_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15,$16,$17,$18)
         RETURNING ${PATIENT_COLUMNS}`,
        [
          input.id,
          input.name,
          input.ageYears ?? null,
          input.sex ?? null,
          input.maxId,
          input.photoUrl ?? null,
          input.dateOfOperation ?? null,
          input.diagnosis ?? null,
          input.histopathology ?? null,
          input.anastomosisType ?? null,
          input.contactEmail ?? null,
          input.phoneNumber ?? null,
          input.whatsappNumber ?? null,
          prefsToDbJson(input.reminderPreferences),
          input.reminderOptOut ?? false,
          input.procedureHospitalId ?? null,
          input.defaultFollowupHospitalId ?? null,
          input.primaryDoctorId ?? null,
        ]
      )
    );
    return toPatient(rows[0]);
  }

  async findPatientById(id: string): Promise<PatientRecord | null> {
    if (!isUuid(id)) return null;
    const { rows } = await this.client.query<PatientRow>(
      `SELECT ${PATIENT_COLUMNS} FROM patients p WHERE p.id = $1`,
      [id]
    );
    return rows[0] ? toPatient(rows[0]) : null;
  }

  async existsByMaxId(maxId: string): Promise<boolean> {
    const { rows } = await this.client.query('SELECT 1 FROM patients WHERE max_id = $1', [maxId]);
    return rows.length > 0;
  }

  async updatePatient(id: string, input: PatientUpdateInput): Promise<PatientRecord | null> {
    if (!isUuid(id)) return null;
    const sets: string[] = [];
    const params: unknown[] = [id];
    for (const [key, column] of UPDATE_COLUMNS) {
      const value = input[key];
      if (value === undefined) continue;
      params.push(
        key === 'reminderPreferences'
          ? prefsToDbJson(value as ReminderPreferences | null)
          : (value as unknown)
      );
      sets.push(
        column === 'reminder_preferences'
          ? `${column} = $${params.length}::jsonb`
          : `${column} = $${params.length}`
      );
    }
    if (sets.length === 0) return this.findPatientById(id);
    const { rows } = await guarded(() =>
      this.client.query<PatientRow>(
        `UPDATE patients AS p SET ${sets.join(', ')} WHERE p.id = $1 RETURNING ${PATIENT_COLUMNS}`,
        params
      )
    );
    return rows[0] ? toPatient(rows[0]) : null;
  }

  async listPatients(): Promise<PatientRecord[]> {
    const { rows } = await this.client.query<PatientRow>(
      `SELECT ${PATIENT_COLUMNS} FROM patients p ORDER BY p.name, p.id`
    );
    return rows.map(toPatient);
  }

  async listDoctorDashboard(hospitalId: string | null): Promise<DashboardPatientRecord[]> {
    if (hospitalId !== null && !isUuid(hospitalId)) return [];
    // Assignment scoping is done by RLS (patients_doctor_select); the pending
    // count is also RLS-scoped (fur_doctor_select).
    const { rows } = await this.client.query<PatientRow & { pending: number }>(
      `SELECT ${PATIENT_COLUMNS},
              (SELECT count(*)::int FROM follow_up_rows f
                WHERE f.patient_id = p.id AND f.status = 'pending') AS pending
         FROM patients p
        WHERE ($1::uuid IS NULL OR EXISTS (
                SELECT 1 FROM follow_up_rows f
                 WHERE f.patient_id = p.id AND f.engagement_hospital_id = $1::uuid))
        ORDER BY p.name, p.id`,
      [hospitalId]
    );
    return rows.map((r) => ({
      patient: toPatient(r),
      pendingSubmissionCount: r.pending,
      hasPending: r.pending > 0,
    }));
  }

  async listCareTeam(patientId: string): Promise<CareTeamMember[]> {
    if (!isUuid(patientId)) return [];
    const { rows } = await guarded(() =>
      this.client.query<{
        doctor_id: string;
        display_name: string;
        is_primary: boolean;
        hospital_id: string | null;
        hospital_name: string | null;
      }>(
        `SELECT doctor_id, display_name, is_primary, hospital_id, hospital_name
           FROM care_team_doctors($1::uuid)`,
        [patientId]
      )
    );
    return rows.map((r) => ({
      doctorId: r.doctor_id,
      displayName: r.display_name,
      isPrimary: r.is_primary === true,
      hospitalId: r.hospital_id,
      hospitalName: r.hospital_name,
    }));
  }
}

/** Build the patient DbPort over a pool that connects as the app role. */
export function makePgPatientDbPort(pool: Pool): DbPort {
  let privilegeCheck: Promise<void> | null = null;
  return {
    async transaction<T>(fn: (repo: PatientRepository) => Promise<T>): Promise<T> {
      privilegeCheck ??= assertNotPrivileged(pool).catch((err: unknown) => {
        privilegeCheck = null;
        throw err;
      });
      await privilegeCheck;
      return withTransaction(pool, (client) => fn(new PgPatientRepository(client)));
    },
  };
}
