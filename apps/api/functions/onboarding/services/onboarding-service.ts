/**
 * Onboarding business logic: own status, hospital options, doctor profile,
 * re-apply, doctor search and connect.
 *
 * Authorization is layered: this service checks the role at the API layer, the
 * V32 definer functions re-check role and account status, and the V31 gates
 * deny pending/rejected users on PHI tables. Errors thrown inside a transaction
 * callback are mapped to AppError OUTSIDE it (after the rollback).
 *
 * Logging: opaque ids and event types only. Never names, phones, the search
 * text or the rejection reason.
 */
import {
  AccountStatusError,
  DbConstraintError,
  DbPermissionError,
  classifyPgError,
  classifyPgPermissionError,
} from '@postopcare/common';
import { AppError } from '../envelope';
import type { OnboardingDeps } from '../deps';
import type { Principal } from '../http';
import type {
  DoctorProfileInput,
  DoctorSearchResult,
  HospitalOption,
  MyStatus,
  OnboardingRepository,
  SessionContext,
} from '../ports/db';

function sessionContext(principal: Principal): SessionContext {
  if (principal.role === 'patient' || principal.role === 'caregiver') {
    const patientId =
      typeof principal.patientId === 'string' && principal.patientId.length > 0
        ? principal.patientId
        : null;
    return { userId: principal.userId, role: principal.role, patientId };
  }
  return { userId: principal.userId, role: principal.role, patientId: null };
}

/** Convert raw database failures into the typed errors this layer maps. */
function normalize(err: unknown): unknown {
  return classifyPgPermissionError(err) ?? classifyPgError(err) ?? err;
}

interface ErrorMapping {
  /** What invalid_input (SQLSTATE 22023 etc.) means for this operation. */
  invalidInput?: () => AppError;
}

function mapError(err: unknown, mapping: ErrorMapping = {}): unknown {
  const e = normalize(err);
  if (e instanceof AccountStatusError) {
    return new AppError('FORBIDDEN', 'Your account is not active yet', {
      accountStatus: e.accountStatus,
    });
  }
  if (e instanceof DbPermissionError) {
    return new AppError('FORBIDDEN', 'Not permitted');
  }
  if (e instanceof DbConstraintError) {
    if (e.kind === 'unique' && e.constraint === 'patient_primary_doctor_set') {
      return new AppError('CONFLICT', 'A doctor is already linked to this patient');
    }
    if (e.kind === 'invalid_input' && mapping.invalidInput) return mapping.invalidInput();
    if (e.kind === 'invalid_input') return new AppError('VALIDATION_ERROR', 'Invalid input');
  }
  return err;
}

async function run<T>(
  deps: OnboardingDeps,
  principal: Principal,
  mapping: ErrorMapping,
  fn: (repo: OnboardingRepository) => Promise<T>
): Promise<T> {
  try {
    return await deps.db.transaction(async (repo) => {
      await repo.setSessionContext(sessionContext(principal));
      return fn(repo);
    });
  } catch (err) {
    throw mapError(err, mapping);
  }
}

export async function getStatus(deps: OnboardingDeps, principal: Principal): Promise<MyStatus> {
  const result = await run(deps, principal, {}, (repo) => repo.getMyStatus());
  if (!result) throw new AppError('NOT_FOUND', 'Account not found');
  return result;
}

export async function listHospitals(
  deps: OnboardingDeps,
  principal: Principal
): Promise<{ hospitals: HospitalOption[] }> {
  const hospitals = await run(deps, principal, {}, (repo) => repo.listHospitals());
  return { hospitals };
}

export async function submitDoctorProfile(
  deps: OnboardingDeps,
  principal: Principal,
  input: DoctorProfileInput
): Promise<{ submitted: true }> {
  if (principal.role !== 'doctor') {
    throw new AppError('FORBIDDEN', 'Only a doctor can submit a doctor profile');
  }
  await run(
    deps,
    principal,
    {
      invalidInput: () =>
        new AppError('VALIDATION_ERROR', 'Hospital is not available', { field: 'hospitalId' }),
    },
    (repo) => repo.submitDoctorProfile(input)
  );
  deps.logger.info('onboarding.doctor_profile.submitted', { userId: principal.userId });
  return { submitted: true };
}

export async function reapply(
  deps: OnboardingDeps,
  principal: Principal
): Promise<{ status: string }> {
  if (principal.role !== 'patient' && principal.role !== 'doctor') {
    throw new AppError('FORBIDDEN', 'Not permitted');
  }
  const count = await deps.counter.incrWithExpire(
    `onboarding_reapply:${principal.userId}`,
    deps.config.reapplyWindowSeconds
  );
  if (count > deps.config.reapplyMaxPerWindow) {
    throw new AppError('RATE_LIMITED', 'Too many re-applications. Try again later.');
  }
  const status = await run(deps, principal, {}, (repo) => repo.reapply());
  deps.logger.info('onboarding.reapplied', { userId: principal.userId });
  return { status };
}

/** Only a (non-caregiver) patient may look for or connect to a doctor. */
function requirePatient(principal: Principal): void {
  if (principal.role !== 'patient') {
    throw new AppError('FORBIDDEN', 'Only a patient can search for or connect to a doctor');
  }
}

export async function searchDoctors(
  deps: OnboardingDeps,
  principal: Principal,
  query: string
): Promise<{ doctors: DoctorSearchResult[] }> {
  requirePatient(principal);
  const doctors = await run(deps, principal, {}, async (repo) => {
    await repo.assertAccountActive();
    return repo.searchDoctors(query);
  });
  deps.logger.info('onboarding.doctors.searched', {
    userId: principal.userId,
    count: doctors.length,
  });
  return { doctors };
}

export async function connectDoctor(
  deps: OnboardingDeps,
  principal: Principal,
  doctorId: string
): Promise<{ connected: true }> {
  requirePatient(principal);
  await run(
    deps,
    principal,
    { invalidInput: () => new AppError('NOT_FOUND', 'Doctor not found') },
    async (repo) => {
      await repo.assertAccountActive();
      await repo.connectDoctor(doctorId);
    }
  );
  deps.logger.info('onboarding.doctor.connected', { userId: principal.userId, doctorId });
  return { connected: true };
}
