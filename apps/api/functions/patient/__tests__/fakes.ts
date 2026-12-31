/**
 * In-memory fakes for the patient ports. No real IO. The FakeDb honors the same
 * RLS visibility rules the V4 policies enforce in PostgreSQL, so unit tests can
 * assert cross-patient access is denied without a database.
 */
import { AccountStatusError, DbConstraintError, DbPermissionError } from '@postopcare/common';
import type { PatientDeps } from '../deps';
import type { Clock } from '../ports/clock';
import type { IdGenerator } from '../ports/ids';
import type { Logger } from '../logger';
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

export class FakeIds implements IdGenerator {
  private n = 0;
  uuid(): string {
    this.n += 1;
    return `patient-uuid-${this.n}`;
  }
}

export class FixedClock implements Clock {
  constructor(private current: Date) {}
  now(): Date {
    return this.current;
  }
}

export const noopLogger: Logger = { info: () => {}, warn: () => {}, error: () => {} };

const DEFAULT_PREFS: ReminderPreferences = {
  smsEnabled: true,
  whatsappEnabled: true,
  timezone: 'Asia/Kolkata',
};

/**
 * In-memory patient repository that enforces the V4 RLS semantics against the
 * last-set session context:
 *   - patient/caregiver: only the row whose id === ctx.patientId is visible.
 *   - admin: all rows visible.
 *   - doctor: NO rows visible (care-team policy deferred to Phase 6).
 */
export class FakeDb implements DbPort, PatientRepository {
  public rows = new Map<string, PatientRecord>();
  public contexts: SessionContext[] = [];
  /** The session user's account status (V31 gate); tests flip it. */
  public accountStatus = 'active';
  private ctx: SessionContext | null = null;

  // WP 3.4 dashboard support: doctor assignments + follow-up engagements.
  /** `${doctorId}:${patientId}` entries (doctor_patient_assignments). */
  public assignments = new Set<string>();
  /**
   * Follow-up engagements: patientId -> list of { hospitalId, pending, draft }.
   * A draft engagement is invisible to the doctor dashboard (V21).
   */
  public engagements = new Map<
    string,
    { hospitalId: string; pending: boolean; draft: boolean }[]
  >();

  constructor(private clock: Clock) {}

  /** doctorId -> directory entry (display name + hospital), as care_team_doctors would return. */
  public doctorDirectory = new Map<
    string,
    { displayName: string; hospitalId: string | null; hospitalName: string | null }
  >();
  /** Test helper: assign a doctor to a patient. */
  assign(doctorId: string, patientId: string): void {
    this.assignments.add(`${doctorId}:${patientId}`);
  }

  /** Test helper: add a follow-up engagement for a patient at a hospital. */
  addEngagement(patientId: string, hospitalId: string, pending: boolean, draft = false): void {
    if (!this.engagements.has(patientId)) this.engagements.set(patientId, []);
    this.engagements.get(patientId)!.push({ hospitalId, pending, draft });
  }

  async transaction<T>(fn: (repo: PatientRepository) => Promise<T>): Promise<T> {
    // Context is set per-transaction by the caller via setSessionContext.
    return fn(this);
  }

  async setSessionContext(ctx: SessionContext): Promise<void> {
    this.ctx = ctx;
    this.contexts.push(ctx);
  }

  async getAccountStatus(): Promise<string | null> {
    return this.accountStatus;
  }

  async assertAccountActive(): Promise<void> {
    if (this.accountStatus !== 'active') throw new AccountStatusError(this.accountStatus);
  }

  /** Mirror RLS: can the current context see this row? */
  private canSee(row: PatientRecord): boolean {
    const ctx = this.ctx;
    if (!ctx) return false;
    if (ctx.role === 'admin') return true;
    if (ctx.role === 'patient' || ctx.role === 'caregiver') {
      return !!ctx.patientId && row.id === ctx.patientId;
    }
    // doctor: denied (no policy yet)
    return false;
  }

  async createPatient(input: NewPatientInput): Promise<PatientRecord> {
    const now = this.clock.now().toISOString();
    const record: PatientRecord = {
      id: input.id,
      name: input.name,
      ageYears: input.ageYears ?? null,
      sex: input.sex ?? null,
      maxId: input.maxId,
      photoUrl: input.photoUrl ?? null,
      dateOfOperation: input.dateOfOperation ?? null,
      diagnosis: input.diagnosis ?? null,
      histopathology: input.histopathology ?? null,
      anastomosisType: input.anastomosisType ?? null,
      contactEmail: input.contactEmail ?? null,
      phoneNumber: input.phoneNumber ?? null,
      whatsappNumber: input.whatsappNumber ?? null,
      reminderPreferences: input.reminderPreferences ?? DEFAULT_PREFS,
      reminderOptOut: input.reminderOptOut ?? false,
      procedureHospitalId: input.procedureHospitalId ?? null,
      defaultFollowupHospitalId: input.defaultFollowupHospitalId ?? null,
      primaryDoctorId: input.primaryDoctorId ?? null,
      createdAt: now,
      updatedAt: now,
    };
    this.rows.set(record.id, record);
    return { ...record };
  }

  async findPatientById(id: string): Promise<PatientRecord | null> {
    const row = this.rows.get(id);
    if (!row || !this.canSee(row)) return null;
    return { ...row };
  }

  async existsByMaxId(maxId: string): Promise<boolean> {
    for (const row of this.rows.values()) {
      if (row.maxId === maxId) return true;
    }
    return false;
  }

  async updatePatient(id: string, input: PatientUpdateInput): Promise<PatientRecord | null> {
    const row = this.rows.get(id);
    if (!row || !this.canSee(row)) return null;
    // Mirror the V18 trigger: a CHANGE to primary_doctor_id / procedure_hospital_id
    // is rejected (SQLSTATE 42501) unless the session role is admin.
    // V31 relaxation: a patient may change the header fields and the procedure
    // hospital (not primary_doctor_id) while pending_review or rejected.
    const relaxed =
      this.ctx?.role === 'patient' && ['pending_review', 'rejected'].includes(this.accountStatus);
    if (this.ctx?.role !== 'admin') {
      const guarded = relaxed
        ? (['primaryDoctorId'] as const)
        : ([
            'primaryDoctorId',
            'procedureHospitalId',
            'maxId',
            'name',
            'ageYears',
            'sex',
            'dateOfOperation',
            'diagnosis',
            'histopathology',
            'anastomosisType',
          ] as const);
      for (const key of guarded) {
        if (input[key] !== undefined && input[key] !== row[key]) {
          throw new DbPermissionError('patients_admin_only_columns');
        }
      }
    }
    if (
      input.maxId !== undefined &&
      [...this.rows.values()].some((r) => r.id !== id && r.maxId === input.maxId)
    ) {
      throw new DbConstraintError('unique', 'patients_max_id_key');
    }
    const updated: PatientRecord = {
      ...row,
      ...Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)),
      updatedAt: this.clock.now().toISOString(),
    } as PatientRecord;
    this.rows.set(id, updated);
    return { ...updated };
  }

  async listPatients(): Promise<PatientRecord[]> {
    return [...this.rows.values()].filter((r) => this.canSee(r)).map((r) => ({ ...r }));
  }

  /**
   * Doctor dashboard (WP 3.4): the current doctor's assigned patients, each
   * with a pending-submission count; when hospitalId is set, only patients with
   * at least one engagement at that hospital.
   */
  async listDoctorDashboard(hospitalId: string | null): Promise<DashboardPatientRecord[]> {
    const ctx = this.ctx;
    if (!ctx || ctx.role !== 'doctor') return [];
    const out: DashboardPatientRecord[] = [];
    for (const row of this.rows.values()) {
      if (!this.assignments.has(`${ctx.userId}:${row.id}`)) continue;
      // V21: the doctor never sees DRAFT rows, so draft engagements do not count.
      const engagements = (this.engagements.get(row.id) ?? []).filter((e) => !e.draft);
      if (hospitalId !== null && !engagements.some((e) => e.hospitalId === hospitalId)) {
        continue; // no engagement at the filtered hospital
      }
      const pendingSubmissionCount = engagements.filter((e) => e.pending).length;
      out.push({
        patient: { ...row },
        pendingSubmissionCount,
        hasPending: pendingSubmissionCount > 0,
      });
    }
    return out;
  }
  /** Care team: primary + assigned doctors of a chart the current context can see. */
  async listCareTeam(patientId: string): Promise<CareTeamMember[]> {
    const row = this.rows.get(patientId);
    if (!row || !this.canSee(row)) return [];
    const ids = new Set<string>();
    if (row.primaryDoctorId) ids.add(row.primaryDoctorId);
    for (const a of this.assignments) {
      const [doctorId, pid] = a.split(':');
      if (pid === patientId) ids.add(doctorId);
    }
    return [...ids]
      .map((doctorId) => {
        const d = this.doctorDirectory.get(doctorId);
        return {
          doctorId,
          displayName: d?.displayName ?? doctorId,
          isPrimary: doctorId === row.primaryDoctorId,
          hospitalId: d?.hospitalId ?? null,
          hospitalName: d?.hospitalName ?? null,
        };
      })
      .sort(
        (a, b) => Number(b.isPrimary) - Number(a.isPrimary) || a.doctorId.localeCompare(b.doctorId)
      );
  }
}

export interface FakeBundle {
  deps: PatientDeps;
  db: FakeDb;
  ids: FakeIds;
  clock: FixedClock;
}

export function makeBundle(now?: Date): FakeBundle {
  const clock = new FixedClock(now ?? new Date('2027-01-01T00:00:00.000Z'));
  const ids = new FakeIds();
  const db = new FakeDb(clock);
  const deps: PatientDeps = { db, clock, ids, logger: noopLogger };
  return { deps, db, ids, clock };
}
