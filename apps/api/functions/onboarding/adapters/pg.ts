/**
 * PostgreSQL adapter for the onboarding DbPort (node-postgres via the shared
 * `@postopcare/common` client).
 *
 * - Calls ONLY the V32 SECURITY DEFINER functions, with parameterized SQL.
 * - The RLS session context goes through `setRlsContext` (conventions.md).
 * - The pool MUST connect as the least-privilege app role; verified lazily once
 *   via {@link assertNotPrivileged}.
 * - Raw pg errors propagate; the service classifies them (their `detail` can
 *   embed values, so nothing is logged here).
 */
import {
  assertAccountActive,
  assertNotPrivileged,
  setRlsContext,
  withTransaction,
  type Pool,
  type PoolClient,
} from '@postopcare/common';
import type {
  DbPort,
  DoctorProfileInput,
  DoctorSearchResult,
  HospitalOption,
  MyStatus,
  OnboardingRepository,
  SessionContext,
  UserRole,
} from '../ports/db';

class PgOnboardingRepository implements OnboardingRepository {
  constructor(private readonly client: PoolClient) {}

  async setSessionContext(ctx: SessionContext): Promise<void> {
    await setRlsContext(this.client, {
      userId: ctx.userId,
      role: ctx.role,
      patientId: ctx.patientId ?? null,
    });
  }

  async assertAccountActive(): Promise<void> {
    await assertAccountActive(this.client);
  }

  async getMyStatus(): Promise<MyStatus | null> {
    const { rows } = await this.client.query<{
      status: string;
      role: UserRole;
      rejection_reason: string | null;
    }>('SELECT status, role, rejection_reason FROM onboarding_my_status()');
    const r = rows[0];
    return r ? { status: r.status, role: r.role, rejectionReason: r.rejection_reason } : null;
  }

  async listHospitals(): Promise<HospitalOption[]> {
    const { rows } = await this.client.query<{ id: string; hospital_name: string }>(
      'SELECT id, hospital_name FROM onboarding_list_hospitals()'
    );
    return rows.map((r) => ({ id: r.id, hospitalName: r.hospital_name }));
  }

  async submitDoctorProfile(input: DoctorProfileInput): Promise<void> {
    await this.client.query('SELECT doctor_submit_profile($1, $2, $3)', [
      input.displayName,
      input.hospitalId,
      input.roleAtHospital,
    ]);
  }

  async reapply(): Promise<string> {
    const { rows } = await this.client.query<{ s: string }>('SELECT onboarding_reapply() AS s');
    return rows[0].s;
  }

  async searchDoctors(query: string): Promise<DoctorSearchResult[]> {
    const { rows } = await this.client.query<{
      doctor_id: string;
      display_name: string;
      hospital_id: string;
      hospital_name: string;
    }>(
      'SELECT doctor_id, display_name, hospital_id, hospital_name FROM patient_search_doctors($1)',
      [query]
    );
    return rows.map((r) => ({
      doctorId: r.doctor_id,
      displayName: r.display_name,
      hospitalId: r.hospital_id,
      hospitalName: r.hospital_name,
    }));
  }

  async connectDoctor(doctorId: string): Promise<void> {
    await this.client.query('SELECT patient_connect_doctor($1)', [doctorId]);
  }
}

export function makePgOnboardingDbPort(pool: Pool): DbPort {
  let check: Promise<void> | null = null;
  const ensureNotPrivileged = async (): Promise<void> => {
    check ??= assertNotPrivileged(pool).catch((err: unknown) => {
      check = null;
      throw err;
    });
    await check;
  };
  return {
    async transaction<T>(fn: (repo: OnboardingRepository) => Promise<T>): Promise<T> {
      await ensureNotPrivileged();
      return withTransaction(pool, (client) => fn(new PgOnboardingRepository(client)));
    },
  };
}
