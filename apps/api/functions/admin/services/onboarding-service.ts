/**
 * Admin onboarding (Stage 1): create doctor logins, create the login for a
 * patient chart, assign doctors to patients. The writes go through the V28
 * admin-only SECURITY DEFINER functions (the app role cannot write `users`).
 *
 * Phone numbers are validated as E.164 (same rule as the OTP flow) and are never
 * logged; only opaque ids are.
 */
import { DbConstraintError, DbPermissionError } from '@postopcare/common';
import { AppError } from '../envelope';
import type { AdminDeps } from '../deps';
import type { Principal } from '../http';
import type { DoctorAccountRecord, SessionContext, UserAccountRecord } from '../ports/db';
const E164 = /^\+[1-9]\d{6,14}$/;
function adminContext(principal: Principal): SessionContext {
  return { userId: principal.userId, role: 'admin', patientId: null };
}
/** Map DB failures (after rollback) to 4xx; anything else is re-thrown (5xx). */
function mapDbError(err: unknown): never {
  if (err instanceof DbPermissionError) {
    throw new AppError('FORBIDDEN', 'You are not permitted to make this change');
  }
  if (err instanceof DbConstraintError) {
    if (err.kind === 'unique') {
      throw new AppError('CONFLICT', 'The account or assignment already exists');
    }
    throw new AppError('VALIDATION_ERROR', 'A submitted value is not valid');
  }
  throw err;
}
function requirePhone(phone: string, field: string): string {
  if (!E164.test(phone)) {
    throw new AppError('VALIDATION_ERROR', `Field '${field}' must be an E.164 phone number`, {
      field,
    });
  }
  return phone;
}
export interface CreateDoctorCommand {
  displayName: string;
  phoneNumber: string;
  email?: string;
}
export async function createDoctor(
  deps: AdminDeps,
  principal: Principal,
  cmd: CreateDoctorCommand
): Promise<UserAccountRecord> {
  const phoneNumber = requirePhone(cmd.phoneNumber, 'phoneNumber');
  const user = await deps.db
    .transaction(async (repo) => {
      await repo.setSessionContext(adminContext(principal));
      return repo.createDoctorUser({
        id: deps.ids.uuid(),
        displayName: cmd.displayName,
        email: cmd.email ?? null,
        phoneNumber,
      });
    })
    .catch(mapDbError);
  deps.logger.info('admin.doctor.created', { doctorId: user.id, userId: principal.userId });
  return user;
}
export async function listDoctors(
  deps: AdminDeps,
  principal: Principal
): Promise<DoctorAccountRecord[]> {
  return deps.db
    .transaction(async (repo) => {
      await repo.setSessionContext(adminContext(principal));
      return repo.listDoctors();
    })
    .catch(mapDbError);
}
export interface LinkPatientUserCommand {
  phoneNumber: string;
}
export async function linkPatientUser(
  deps: AdminDeps,
  principal: Principal,
  patientId: string,
  cmd: LinkPatientUserCommand
): Promise<UserAccountRecord> {
  const phoneNumber = requirePhone(cmd.phoneNumber, 'phoneNumber');
  const user = await deps.db
    .transaction(async (repo) => {
      await repo.setSessionContext(adminContext(principal));
      const name = await repo.getPatientName(patientId);
      if (name === null) {
        throw new AppError('NOT_FOUND', 'Patient not found');
      }
      return repo.linkPatientUser({
        userId: deps.ids.uuid(),
        patientId,
        displayName: name,
        phoneNumber,
      });
    })
    .catch(mapDbError);
  deps.logger.info('admin.patient_user.linked', {
    patientId,
    patientUserId: user.id,
    userId: principal.userId,
  });
  return user;
}
export async function assignDoctor(
  deps: AdminDeps,
  principal: Principal,
  patientId: string,
  doctorId: string
): Promise<void> {
  await deps.db
    .transaction(async (repo) => {
      await repo.setSessionContext(adminContext(principal));
      if ((await repo.getPatientName(patientId)) === null) {
        throw new AppError('NOT_FOUND', 'Patient not found');
      }
      const role = await repo.getUserRole(doctorId);
      if (role === null) throw new AppError('NOT_FOUND', 'Doctor not found');
      if (role !== 'doctor') {
        throw new AppError('VALIDATION_ERROR', 'Target user is not a doctor', {
          field: 'doctorId',
        });
      }
      await repo.assignDoctor(doctorId, patientId);
    })
    .catch(mapDbError);
  deps.logger.info('admin.assignment.created', { patientId, doctorId, userId: principal.userId });
}
