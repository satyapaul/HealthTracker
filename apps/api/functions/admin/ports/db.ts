/**
 * Database port for the admin domain (WP 3.2 — hospital registry management).
 *
 * All writes run under the RLS context (role='admin'); the V8 §2.10/§2.11
 * policies are the second gate. Parameterized queries only; the concrete
 * adapter is faked in unit tests.
 */

export type UserRole = 'patient' | 'caregiver' | 'doctor' | 'admin';
export type HospitalType = 'general' | 'specialty' | 'clinic' | 'daycare' | 'virtual';
export type HospitalStatus = 'active' | 'inactive';
export type AffiliationStatus = 'active' | 'inactive';

export interface SessionContext {
  userId: string;
  role: UserRole;
  patientId?: string | null;
}

export interface HospitalRecord {
  id: string;
  hospitalCode: string;
  hospitalName: string;
  hospitalType: HospitalType;
  addressLine1: string | null;
  addressLine2: string | null;
  city: string | null;
  state: string | null;
  country: string | null;
  postalCode: string | null;
  phone: string | null;
  websiteUrl: string | null;
  logoUrl: string | null;
  status: HospitalStatus;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface NewHospitalInput {
  id: string;
  hospitalCode: string;
  hospitalName: string;
  hospitalType: HospitalType;
  addressLine1?: string | null;
  addressLine2?: string | null;
  city?: string | null;
  state?: string | null;
  country?: string | null;
  postalCode?: string | null;
  phone?: string | null;
  websiteUrl?: string | null;
  logoUrl?: string | null;
  createdBy: string;
}

/** Mutable hospital fields (id + hospital_code are immutable, H-02). */
export interface HospitalUpdateInput {
  hospitalName?: string;
  hospitalType?: HospitalType;
  addressLine1?: string | null;
  addressLine2?: string | null;
  city?: string | null;
  state?: string | null;
  country?: string | null;
  postalCode?: string | null;
  phone?: string | null;
  websiteUrl?: string | null;
  logoUrl?: string | null;
}

export interface HospitalSearchQuery {
  search?: string; // matches name / code / city
  type?: HospitalType;
  status?: HospitalStatus;
  limit: number;
  offset: number;
}

export interface AffiliationRecord {
  id: string;
  doctorId: string;
  hospitalId: string;
  roleAtHospital: string | null;
  isPrimary: boolean;
  status: AffiliationStatus;
  grantedBy: string;
  grantedAt: string;
}

export interface NewAffiliationInput {
  id: string;
  doctorId: string;
  hospitalId: string;
  roleAtHospital: string | null;
  isPrimary: boolean;
  grantedBy: string;
}

export interface AffiliationUpdateInput {
  roleAtHospital?: string | null;
  isPrimary?: boolean;
  status?: AffiliationStatus;
}

// ── Onboarding (Stage 1; V28/V29 SECURITY DEFINER functions) ──────────────────
export interface UserAccountRecord {
  id: string;
  role: UserRole;
  displayName: string;
  email: string | null;
  phoneNumber: string | null;
  status: string;
  linkedPatientId: string | null;
}
export interface DoctorAccountRecord {
  id: string;
  displayName: string;
  email: string | null;
  phoneNumber: string | null;
  status: string;
  createdAt: string;
}
export interface NewDoctorUserInput {
  id: string;
  displayName: string;
  email: string | null;
  phoneNumber: string | null;
}
export interface LinkPatientUserInput {
  userId: string;
  patientId: string;
  displayName: string;
  phoneNumber: string;
}
// ── Self-onboarding review queue (V32 definer functions) ──────────────────────
export type ReviewQueueStatus = 'pending_review' | 'rejected';
export type ReviewDecision = 'approve' | 'reject';

export interface ReviewQueueItem {
  userId: string;
  role: UserRole;
  status: string;
  displayName: string;
  phoneNumber: string | null;
  createdAt: string;
  /** Latest status-history reason (e.g. 'signup', or the rejection reason). */
  lastReason: string | null;
  patient: {
    id: string;
    name: string;
    maxId: string;
    ageYears: number | null;
    sex: string | null;
    dateOfOperation: string | null;
    diagnosis: string | null;
    histopathology: string | null;
    anastomosisType: string | null;
    procedureHospitalId: string | null;
  } | null;
  doctor: { hospitalId: string; hospitalName: string; roleAtHospital: string | null } | null;
  possibleDuplicate: boolean;
}

/** Raised by the adapter for admin_review_user's P0002 / 55000 SQLSTATEs. */
export class ReviewStateError extends Error {
  readonly kind: 'not_found' | 'not_pending';
  constructor(kind: 'not_found' | 'not_pending') {
    super(`Review target ${kind}`);
    this.name = 'ReviewStateError';
    this.kind = kind;
  }
}

/** Transaction-scoped admin repository. */
export interface AdminRepository {
  setSessionContext(ctx: SessionContext): Promise<void>;

  // ── Hospitals ──────────────────────────────────────────────────────────────
  getHospitalById(id: string): Promise<HospitalRecord | null>;
  getHospitalByCode(code: string): Promise<HospitalRecord | null>;
  createHospital(input: NewHospitalInput): Promise<HospitalRecord>;
  updateHospital(id: string, input: HospitalUpdateInput): Promise<HospitalRecord | null>;
  setHospitalStatus(id: string, status: HospitalStatus): Promise<HospitalRecord | null>;
  searchHospitals(q: HospitalSearchQuery): Promise<HospitalRecord[]>;

  // ── Affiliations ─────────────────────────────────────────────────────────────
  /** Role of a user by id, or null if the user doesn't exist. */
  getUserRole(userId: string): Promise<UserRole | null>;
  findAffiliation(doctorId: string, hospitalId: string): Promise<AffiliationRecord | null>;
  getAffiliationById(id: string): Promise<AffiliationRecord | null>;
  /** True if the doctor already has an active primary affiliation. */
  hasPrimaryAffiliation(doctorId: string): Promise<boolean>;
  addAffiliation(input: NewAffiliationInput): Promise<AffiliationRecord>;
  updateAffiliation(id: string, input: AffiliationUpdateInput): Promise<AffiliationRecord | null>;
  // ── Onboarding ───────────────────────────────────────────────────────────────
  /** Active and inactive doctor accounts (admin_list_doctors). */
  listDoctors(): Promise<DoctorAccountRecord[]>;
  /** Create a doctor login (users row + sms identity when a phone is given). */
  createDoctorUser(input: NewDoctorUserInput): Promise<UserAccountRecord>;
  /** The patient chart's display name, or null if the chart does not exist. */
  getPatientName(patientId: string): Promise<string | null>;
  /** Create the patient login linked to an existing chart. */
  linkPatientUser(input: LinkPatientUserInput): Promise<UserAccountRecord>;
  /** Assign a doctor to a patient (doctor_patient_assignments). */
  assignDoctor(doctorId: string, patientId: string): Promise<void>;
  // ── Self-onboarding review ─────────────────────────────────────────────────
  listReviewQueue(status: ReviewQueueStatus): Promise<ReviewQueueItem[]>;
  /** Approve or reject a pending user; returns the new status. */
  reviewUser(userId: string, decision: ReviewDecision, reason: string | null): Promise<string>;
}

/** DB port entrypoint: run work inside a single transaction. */
export interface DbPort {
  transaction<T>(fn: (repo: AdminRepository) => Promise<T>): Promise<T>;
}
