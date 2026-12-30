/**
 * In-memory fakes for the onboarding ports. No real IO. FakeDb models the V32
 * definer functions closely enough to exercise the service rules: account
 * status gates, minimal search projection, single primary doctor.
 */
import { AccountStatusError } from '@postopcare/common';
import type { OnboardingDeps } from '../deps';
import type { Logger } from '../logger';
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
import type { CounterPort } from '../ports/limiter';

export interface LogLine {
  event: string;
  fields?: Record<string, unknown>;
}

export function makeRecordingLogger(): Logger & { lines: LogLine[] } {
  const lines: LogLine[] = [];
  const rec = (event: string, fields?: Record<string, unknown>): void => {
    lines.push({ event, fields });
  };
  return { lines, info: rec, warn: rec, error: rec };
}

export interface FakeUser {
  id: string;
  role: UserRole;
  status: string;
  rejectionReason?: string | null;
  displayName?: string;
  patientId?: string | null;
}

export interface FakeDoctor {
  id: string;
  displayName: string;
  hospitalId: string;
  hospitalName: string;
  active?: boolean;
}

export class FakeDb implements DbPort, OnboardingRepository {
  public users = new Map<string, FakeUser>();
  public hospitals: HospitalOption[] = [];
  public doctors: FakeDoctor[] = [];
  /** patientId -> primary doctor id. */
  public primaryDoctor = new Map<string, string>();
  public profiles: (DoctorProfileInput & { userId: string })[] = [];
  public lastSearch: string | null = null;
  private ctx: SessionContext | null = null;

  async transaction<T>(fn: (repo: OnboardingRepository) => Promise<T>): Promise<T> {
    return fn(this);
  }

  async setSessionContext(ctx: SessionContext): Promise<void> {
    this.ctx = ctx;
  }

  private me(): FakeUser {
    const u = this.ctx ? this.users.get(this.ctx.userId) : undefined;
    if (!u) throw Object.assign(new Error('no user'), { code: '42501' });
    return u;
  }

  async assertAccountActive(): Promise<void> {
    const u = this.ctx ? this.users.get(this.ctx.userId) : undefined;
    if (!u || u.status !== 'active') throw new AccountStatusError(u?.status ?? 'unknown');
  }

  async getMyStatus(): Promise<MyStatus | null> {
    const u = this.ctx ? this.users.get(this.ctx.userId) : undefined;
    if (!u) return null;
    return {
      status: u.status,
      role: u.role,
      rejectionReason: u.status === 'rejected' ? (u.rejectionReason ?? null) : null,
    };
  }

  async listHospitals(): Promise<HospitalOption[]> {
    return this.hospitals;
  }

  async submitDoctorProfile(input: DoctorProfileInput): Promise<void> {
    const u = this.me();
    if (u.role !== 'doctor' || !['pending_review', 'rejected'].includes(u.status)) {
      throw Object.assign(new Error('denied'), { code: '42501' });
    }
    if (!this.hospitals.some((h) => h.id === input.hospitalId)) {
      throw Object.assign(new Error('hospital'), { code: '22023' });
    }
    this.profiles.push({ ...input, userId: u.id });
    u.displayName = input.displayName;
  }

  async reapply(): Promise<string> {
    const u = this.me();
    if (u.status !== 'rejected') throw Object.assign(new Error('denied'), { code: '42501' });
    u.status = 'pending_review';
    return u.status;
  }

  async searchDoctors(query: string): Promise<DoctorSearchResult[]> {
    this.lastSearch = query;
    const q = query.toLowerCase();
    return this.doctors
      .filter((d) => d.active !== false && d.displayName.toLowerCase().includes(q))
      .slice(0, 20)
      .map((d) => ({
        doctorId: d.id,
        displayName: d.displayName,
        hospitalId: d.hospitalId,
        hospitalName: d.hospitalName,
      }));
  }

  async connectDoctor(doctorId: string): Promise<void> {
    const u = this.me();
    const doc = this.doctors.find((d) => d.id === doctorId && d.active !== false);
    if (!doc) throw Object.assign(new Error('not available'), { code: '22023' });
    if (!u.patientId || this.primaryDoctor.has(u.patientId)) {
      throw Object.assign(new Error('already linked'), {
        code: '23505',
        constraint: 'patient_primary_doctor_set',
      });
    }
    this.primaryDoctor.set(u.patientId, doctorId);
  }
}

export class FakeCounter implements CounterPort {
  public store = new Map<string, number>();
  async incrWithExpire(key: string): Promise<number> {
    const n = (this.store.get(key) ?? 0) + 1;
    this.store.set(key, n);
    return n;
  }
}

export interface FakeBundle {
  deps: OnboardingDeps;
  db: FakeDb;
  counter: FakeCounter;
  logger: ReturnType<typeof makeRecordingLogger>;
}

export function makeBundle(): FakeBundle {
  const db = new FakeDb();
  const counter = new FakeCounter();
  const logger = makeRecordingLogger();
  const deps: OnboardingDeps = {
    db,
    counter,
    logger,
    config: { reapplyMaxPerWindow: 5, reapplyWindowSeconds: 86_400 },
  };
  return { deps, db, counter, logger };
}
