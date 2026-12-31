/**
 * Thin, typed endpoint wrappers over the API client. One function per backend
 * route the SPA calls; keeps components free of path/shape details.
 */
import { api, ApiError } from './client';
import { getSessionToken } from './session';
import { runtimeConfig } from '../config/runtime';
import type {
  Attachment,
  AttachmentViewUrl,
  CareTeamMember,
  ChatMessage,
  ChatThreadInfo,
  DoctorAccount,
  DoctorResponse,
  DoseChange,
  FollowUpRow,
  HospitalRecord,
  HospitalSummary,
  NotificationItem,
  AccountStatus,
  DoctorSearchResult,
  OnboardingHospital,
  OnboardingStatus,
  PatientChart,
  ReviewQueueEntry,
} from './types';

// ── Auth (SPEC §12 / WP 1.1) — contract: apps/api/functions/auth ────────────
export type UserRoleName = 'patient' | 'caregiver' | 'doctor' | 'admin';

/** POST /auth/otp/send response. */
export interface OtpSendResult {
  challengeId: string;
  expiresAt: string;
  resendAfterSeconds: number;
}

/** POST /auth/otp/verify response. */
export interface OtpVerifyResult {
  sessionToken: string;
  expiresAt: string;
  user: { id: string; role: UserRoleName; displayName: string; status?: AccountStatus };
}

/** GET /auth/me response. */
export interface MeResult {
  id: string;
  role: UserRoleName;
  displayName: string;
  email: string | null;
  status: AccountStatus;
  linkedPatientId: string | null;
}

export const authApi = {
  /** Start an SMS OTP sign-in (phone must be E.164). */
  requestOtp: (phoneE164: string) =>
    api.post<OtpSendResult>('/auth/otp/send', { phone_number: phoneE164 }, { auth: false }),
  /**
   * Verify an OTP code; returns the opaque session token + minimal user.
   * `signupRole` only matters for a first-time sign-in (the server ignores it for
   * an existing account); it is sent only in Create account mode.
   */
  verifyOtp: (challengeId: string, otp: string, signupRole?: 'patient' | 'doctor') =>
    api.post<OtpVerifyResult>(
      '/auth/otp/verify',
      // Plain sign-in sends no signupRole; only Create account mode does.
      signupRole ? { challengeId, otp, signupRole } : { challengeId, otp },
      { auth: false }
    ),
  /** Resolve the signed-in user (role + linked patient) for the stored token. */
  me: () => api.get<MeResult>('/auth/me'),
  /** Revoke the current session server-side. */
  signOut: () => api.del<null>('/auth/session'),
};

/** OAuth providers shown on the welcome screen (redirect-based). */
export type OAuthProvider = 'google' | 'x' | 'facebook';

// ── Patient chart + follow-up (WP 2.1 / 2.2 / 3.3) ──────────────────────────
export const patientApi = {
  getChart: (patientId: string) => api.get<PatientChart>(`/patients/${patientId}`),
  listRows: () => api.get<{ rows: FollowUpRow[] }>('/followup/rows'),
  /** Doctors on the patient's care team (primary first). */
  getCareTeam: (patientId: string) =>
    api.get<{ doctors: CareTeamMember[] }>(`/patients/${patientId}/care-team`),
  /** Patient/caregiver-editable contact + reminder fields only. */
  updateProfile: (patientId: string, body: ProfileUpdateBody) =>
    api.patch<PatientChart>(`/patients/${patientId}`, body),
  /** Application profile edit (server allows it while pending_review/rejected only). */
  updateApplication: (patientId: string, body: ApplicationChartBody) =>
    api.patch<PatientChart>(`/patients/${patientId}`, body),
};

// ── Self-onboarding (sign-up status, doctor profile, find a doctor) ─────────
export const onboardingApi = {
  status: () => api.get<OnboardingStatus>('/onboarding/status'),
  hospitals: () => api.get<{ hospitals: OnboardingHospital[] }>('/onboarding/hospitals'),
  /** Doctor only: submit name + hospital for review. */
  doctorProfile: (body: { displayName: string; hospitalId: string; roleAtHospital?: string }) =>
    api.put<{ submitted: boolean }>('/onboarding/doctor-profile', body),
  /** Rejected user: send the corrected application back for review. */
  reapply: () => api.post<{ status: AccountStatus }>('/onboarding/reapply'),
  searchDoctors: (q: string) =>
    api.get<{ doctors: DoctorSearchResult[] }>('/onboarding/doctors', { query: { q } }),
  connectDoctor: (doctorId: string) =>
    api.post<{ connected: boolean }>('/onboarding/connect-doctor', { doctorId }),
};
/** Header fields a patient may edit only while the application is pending or rejected. */
export interface ApplicationChartBody {
  name?: string;
  ageYears?: number;
  sex?: string;
  maxId?: string;
  dateOfOperation?: string;
  diagnosis?: string;
  histopathology?: string;
  anastomosisType?: string;
  procedureHospitalId?: string;
}

/** Fields a patient may change on their own chart (admin-only fields excluded). */
export interface ProfileUpdateBody {
  contactEmail?: string;
  phoneNumber?: string;
  whatsappNumber?: string;
  reminderOptOut?: boolean;
  reminderPreferences?: { smsEnabled: boolean; whatsappEnabled: boolean; timezone: string };
}

/** Request body for creating a draft follow-up row (POST /followup/rows). */
export interface CreateFollowUpBody {
  ppDate: string;
  /** Required (v1.7): every row is tied to a hospital engagement. */
  engagementHospitalId: string;
  labValues: Record<string, number | string>;
  drugLevels: Record<string, number>;
  patientReportedDoses: Record<string, string>;
  weightKg?: number;
  notes?: string;
}

export const followupApi = {
  /** Create a draft row (status 'draft'). */
  createDraft: (body: CreateFollowUpBody) => api.post<FollowUpRow>('/followup/rows', body),
  /** Submit a draft for doctor review (status -> 'pending'). */
  submit: (rowId: string) => api.put<FollowUpRow>(`/followup/rows/${rowId}/submit`),
  /** Read a single row. */
  getRow: (rowId: string) => api.get<FollowUpRow>(`/followup/rows/${rowId}`),
};

// ── Doctor response + dose changes (WP 2.3) ─────────────────────────────────
export const doseApi = {
  getResponse: (rowId: string) => api.get<DoctorResponse>(`/followup/rows/${rowId}/response`),
  getDoseChanges: (rowId: string) =>
    api.get<{ doseChanges: DoseChange[] }>(`/followup/rows/${rowId}/dose-changes`),
};

// ── Doctor dashboard (WP 3.4 / D-13) ────────────────────────────────────────
export interface DoctorPatientEntry {
  patient: PatientChart;
  pendingSubmissionCount: number;
  hasPending: boolean;
}

export const doctorApi = {
  /** Assigned patients + pending badges; optional hospital filter (D-13). */
  listPatients: (hospitalId?: string) =>
    api.get<{ patients: DoctorPatientEntry[] }>('/patients', {
      query: hospitalId ? { hospital_id: hospitalId } : undefined,
    }),
  /** A specific patient's follow-up rows across dates (RLS: assigned only). */
  getPatientRows: (patientId: string) =>
    api.get<{ rows: FollowUpRow[] }>(`/followup/patients/${patientId}/rows`),
};

// ── Hospitals (WP 3.1 / 3.3) ────────────────────────────────────────────────
export const hospitalApi = {
  /** Patient picker: the primary doctor's active affiliations + Virtual (pinned). */
  forPatient: (patientId: string) =>
    api.get<{ hospitals: HospitalSummary[] }>('/hospitals', { query: { forPatient: patientId } }),
};

// ── Lab-report attachments (presign -> PUT -> confirm) ──────────────────────
export const attachmentApi = {
  presign: (rowId: string, file: { filename: string; mimeType: string; fileSizeBytes: number }) =>
    api.post<{ uploadUrl: string; objectKey: string; expiresAt: string }>(
      `/followup/rows/${rowId}/attachments/presign`,
      file
    ),
  confirm: (rowId: string, objectKey: string, filename: string) =>
    api.post<{ attachmentId: string; scanStatus: Attachment['scanStatus'] }>(
      `/followup/rows/${rowId}/attachments/confirm`,
      { objectKey, filename }
    ),
  list: (rowId: string) =>
    api.get<{ attachments: Attachment[] }>(`/followup/rows/${rowId}/attachments`),
  /** Short-lived signed URL (about 5 minutes) for a clean report. */
  viewUrl: (rowId: string, attachmentId: string, disposition: 'inline' | 'attachment' = 'inline') =>
    api.get<AttachmentViewUrl>(`/followup/rows/${rowId}/attachments/${attachmentId}/url`, {
      query: disposition === 'inline' ? undefined : { disposition },
    }),
};
/** Upload one file to a row: presign, PUT the bytes to the signed URL, confirm. */
export async function uploadAttachment(rowId: string, file: File) {
  const mimeType = file.type || 'application/octet-stream';
  const signed = await attachmentApi.presign(rowId, {
    filename: file.name,
    mimeType,
    fileSizeBytes: file.size,
  });
  let put: Response;
  try {
    put = await fetch(signed.uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': mimeType },
      body: file,
    });
  } catch {
    throw new ApiError('NETWORK_ERROR', 'The file could not be uploaded.', 0);
  }
  if (!put.ok) {
    throw new ApiError('UPLOAD_FAILED', 'The file could not be uploaded.', put.status);
  }
  return attachmentApi.confirm(rowId, signed.objectKey, file.name);
}

// ── Doctor review / prescription (WP 2.3) ───────────────────────────────────
export interface ReviewBody {
  doctorPrescribedDoses: Record<string, string>;
  additionalTests?: string[];
  additionalMedications?: string;
  clinicalNotes?: string;
  nextFollowupIntervalDays?: number;
  doseChangeReason?: string;
}
export const reviewApi = {
  /** Review a pending row (creates the doctor response + dose changes). */
  submit: (rowId: string, body: ReviewBody) =>
    api.put<{ responseId: string; status: 'reviewed' }>(`/followup/rows/${rowId}/response`, body),
  /** Amend the prescription of an already-reviewed row. */
  amend: (
    rowId: string,
    body: { doctorPrescribedDoses: Record<string, string>; doseChangeReason?: string }
  ) => api.put<unknown>(`/followup/rows/${rowId}/prescription`, body),
};

// ── Chat (WP 5.1) ───────────────────────────────────────────────────────────
export const chatApi = {
  listThreads: (patientId: string) =>
    api.get<{ threads: ChatThreadInfo[] }>(`/chat/threads/${patientId}`),
  listMessages: (threadId: string) =>
    api.get<{ messages: ChatMessage[] }>(`/chat/threads/${threadId}/messages`),
  send: (threadId: string, body: string, urgencyFlag?: 'routine_query' | 'symptom_concern') =>
    api.post<{ messageId: string; createdAt: string; released: boolean }>(
      `/chat/threads/${threadId}/messages`,
      { body, urgencyFlag }
    ),
  /** Create (or fetch) the patient↔care-team thread once the patient has a doctor. */
  ensureCareTeamThread: (patientId: string) =>
    api.post<{ thread: ChatThreadInfo }>(`/chat/threads/${patientId}/care-team`, {}),
  markRead: (threadId: string, messageIds: string[]) =>
    api.post<unknown>(`/chat/threads/${threadId}/read`, { messageIds }),
};

// ── Notifications ───────────────────────────────────────────────────────────
export const notificationApi = {
  list: () => api.get<{ notifications: NotificationItem[]; unreadCount: number }>('/notifications'),
  markRead: (id: string) => api.patch<unknown>(`/notifications/${id}/read`),
};

/**
 * Subscribe to the server-sent event stream (chat + notification pushes).
 * Returns an unsubscribe function; a no-op where EventSource is unavailable, in
 * which case callers rely on their polling fallback.
 */
export function subscribeEvents(onEvent: (type: string) => void): () => void {
  const token = getSessionToken();
  if (typeof EventSource === 'undefined' || !token) return () => {};
  const es = new EventSource(
    `${runtimeConfig.apiBaseUrl}/events?token=${encodeURIComponent(token)}`
  );
  const handler = (e: MessageEvent) => onEvent(e.type);
  for (const t of ['message', 'chat.message', 'chat.read']) {
    es.addEventListener(t, handler as EventListener);
  }
  es.onmessage = handler;
  return () => es.close();
}

// ── Admin (Stage 1 onboarding + hospital registry) ──────────────────────────
export interface NewPatientBody {
  name: string;
  ageYears: number;
  sex: string;
  maxId: string;
  dateOfOperation: string;
  diagnosis: string;
  histopathology: string;
  anastomosisType: string;
  contactEmail: string;
  procedureHospitalId: string;
  primaryDoctorId?: string;
}
export interface NewHospitalBody {
  hospitalCode: string;
  hospitalName: string;
  hospitalType: string;
  addressLine1: string;
  city: string;
  country: string;
}
export const adminApi = {
  createPatient: (body: NewPatientBody) => api.post<PatientChart>('/patients', body),
  linkPatientUser: (patientId: string, phoneNumber: string) =>
    api.post<{ user: { id: string } }>(`/admin/patients/${patientId}/user`, { phoneNumber }),
  assignDoctor: (patientId: string, doctorId: string) =>
    api.post<{ patientId: string; doctorId: string }>(`/admin/patients/${patientId}/assignments`, {
      doctorId,
    }),
  listDoctors: () => api.get<{ doctors: DoctorAccount[] }>('/admin/doctors'),
  createDoctor: (body: { displayName: string; phoneNumber: string; email?: string }) =>
    api.post<{ doctor: DoctorAccount }>('/admin/doctors', body),
  listHospitals: (query?: { search?: string; status?: string }) =>
    api.get<{ hospitals: HospitalRecord[] }>('/admin/hospitals', { query }),
  createHospital: (body: NewHospitalBody) =>
    api.post<{ id: string; hospitalCode: string; status: string }>('/admin/hospitals', body),
  setHospitalStatus: (id: string, status: 'active' | 'inactive') =>
    api.patch<{ id: string; status: string }>(`/admin/hospitals/${id}/status`, { status }),
  reviewQueue: (status: 'pending_review' | 'rejected') =>
    api.get<{ items: ReviewQueueEntry[] }>('/admin/onboarding/queue', { query: { status } }),
  approveUser: (userId: string) =>
    api.post<{ userId: string; status: AccountStatus }>(`/admin/onboarding/${userId}/approve`),
  rejectUser: (userId: string, reason: string) =>
    api.post<{ userId: string; status: AccountStatus }>(`/admin/onboarding/${userId}/reject`, {
      reason,
    }),
  addAffiliation: (hospitalId: string, doctorId: string) =>
    api.post<{ affiliationId: string }>(`/admin/hospitals/${hospitalId}/affiliations`, {
      doctorId,
    }),
};
