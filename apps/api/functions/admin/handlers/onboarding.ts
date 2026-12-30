/**
 * Admin onboarding endpoints (Stage 1):
 *   GET  /admin/doctors
 *   POST /admin/doctors
 *   POST /admin/patients/{patientId}/user
 *   POST /admin/patients/{patientId}/assignments
 */
import type { AdminDeps } from '../deps';
import type { AdminRequest } from '../http';
import { AppError, respondOk, type HttpResponse } from '../envelope';
import { optionalString, parseJsonBody, requireAdmin, requireString } from '../http';
import {
  assignDoctor,
  createDoctor,
  linkPatientUser,
  listDoctors,
} from '../services/onboarding-service';
function pathId(req: AdminRequest, name: string): string {
  const v = req.pathParams[name];
  if (!v || v.trim() === '') {
    throw new AppError('VALIDATION_ERROR', `Path parameter '${name}' is required`, { field: name });
  }
  return v.trim();
}
export async function handleListDoctors(deps: AdminDeps, req: AdminRequest): Promise<HttpResponse> {
  const principal = requireAdmin(req);
  return respondOk({ doctors: await listDoctors(deps, principal) });
}
export async function handleCreateDoctor(
  deps: AdminDeps,
  req: AdminRequest
): Promise<HttpResponse> {
  const principal = requireAdmin(req);
  const body = parseJsonBody(req);
  const user = await createDoctor(deps, principal, {
    displayName: requireString(body, 'displayName'),
    phoneNumber: requireString(body, 'phoneNumber'),
    email: optionalString(body, 'email'),
  });
  return respondOk({ doctor: user }, 201);
}
export async function handleLinkPatientUser(
  deps: AdminDeps,
  req: AdminRequest
): Promise<HttpResponse> {
  const principal = requireAdmin(req);
  const patientId = pathId(req, 'patientId');
  const body = parseJsonBody(req);
  const user = await linkPatientUser(deps, principal, patientId, {
    phoneNumber: requireString(body, 'phoneNumber'),
  });
  return respondOk({ user }, 201);
}
export async function handleAssignDoctor(
  deps: AdminDeps,
  req: AdminRequest
): Promise<HttpResponse> {
  const principal = requireAdmin(req);
  const patientId = pathId(req, 'patientId');
  const body = parseJsonBody(req);
  const doctorId = requireString(body, 'doctorId');
  await assignDoctor(deps, principal, patientId, doctorId);
  return respondOk({ patientId, doctorId }, 201);
}
