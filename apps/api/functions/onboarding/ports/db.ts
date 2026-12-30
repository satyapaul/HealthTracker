/**
 * Database port for the onboarding domain (self sign-up, doctor profile,
 * re-apply, doctor search and connect).
 *
 * Every operation is a narrow SECURITY DEFINER function from V32 (the app role
 * has no direct table access for these flows). Parameterized calls only; the
 * concrete adapter is faked in unit tests.
 */
export type UserRole = 'patient' | 'caregiver' | 'doctor' | 'admin';

export interface SessionContext {
  userId: string;
  role: UserRole;
  patientId?: string | null;
}

export interface MyStatus {
  status: string;
  role: UserRole;
  /** Latest rejection reason; only ever returned to the rejected user themself. */
  rejectionReason: string | null;
}

export interface HospitalOption {
  id: string;
  hospitalName: string;
}

export interface DoctorProfileInput {
  displayName: string;
  hospitalId: string;
  roleAtHospital: string | null;
}

/** Minimal doctor search projection: name and hospital only. */
export interface DoctorSearchResult {
  doctorId: string;
  displayName: string;
  hospitalId: string;
  hospitalName: string;
}

export interface OnboardingRepository {
  setSessionContext(ctx: SessionContext): Promise<void>;
  /** Throws AccountStatusError (from @postopcare/common) unless the account is active. */
  assertAccountActive(): Promise<void>;
  getMyStatus(): Promise<MyStatus | null>;
  listHospitals(): Promise<HospitalOption[]>;
  submitDoctorProfile(input: DoctorProfileInput): Promise<void>;
  /** rejected -> pending_review; returns the new status. */
  reapply(): Promise<string>;
  searchDoctors(query: string): Promise<DoctorSearchResult[]>;
  connectDoctor(doctorId: string): Promise<void>;
}

/** DB port entrypoint: run work inside a single transaction. */
export interface DbPort {
  transaction<T>(fn: (repo: OnboardingRepository) => Promise<T>): Promise<T>;
}
