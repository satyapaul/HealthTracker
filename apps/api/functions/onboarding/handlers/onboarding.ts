/**
 * Onboarding route handlers: validate input at the edge, call the service.
 */
import type { OnboardingDeps } from '../deps';
import type { OnboardingRequest } from '../http';
import { AppError, respondOk, type HttpResponse } from '../envelope';
import { parseJsonBody, requirePrincipal, requireText, requireUuid } from '../http';
import {
  connectDoctor,
  getStatus,
  listHospitals,
  reapply,
  searchDoctors,
  submitDoctorProfile,
} from '../services/onboarding-service';

export async function handleGetStatus(
  deps: OnboardingDeps,
  req: OnboardingRequest
): Promise<HttpResponse> {
  return respondOk(await getStatus(deps, requirePrincipal(req)));
}

export async function handleListHospitals(
  deps: OnboardingDeps,
  req: OnboardingRequest
): Promise<HttpResponse> {
  return respondOk(await listHospitals(deps, requirePrincipal(req)));
}

export async function handlePutDoctorProfile(
  deps: OnboardingDeps,
  req: OnboardingRequest
): Promise<HttpResponse> {
  const principal = requirePrincipal(req);
  const body = parseJsonBody(req);
  const displayName = requireText(body, 'displayName', 2, 120);
  const hospitalId = requireUuid(body, 'hospitalId');
  const rawRole = body.roleAtHospital;
  let roleAtHospital: string | null = null;
  if (rawRole !== undefined && rawRole !== null && rawRole !== '') {
    roleAtHospital = requireText(body, 'roleAtHospital', 1, 120);
  }
  return respondOk(
    await submitDoctorProfile(deps, principal, { displayName, hospitalId, roleAtHospital })
  );
}

export async function handleReapply(
  deps: OnboardingDeps,
  req: OnboardingRequest
): Promise<HttpResponse> {
  return respondOk(await reapply(deps, requirePrincipal(req)));
}

export async function handleSearchDoctors(
  deps: OnboardingDeps,
  req: OnboardingRequest
): Promise<HttpResponse> {
  const principal = requirePrincipal(req);
  const q = (req.query.q ?? '').trim();
  if (q.length < 2 || q.length > 60) {
    throw new AppError('VALIDATION_ERROR', "Query 'q' must be 2-60 characters", { field: 'q' });
  }
  return respondOk(await searchDoctors(deps, principal, q));
}

export async function handleConnectDoctor(
  deps: OnboardingDeps,
  req: OnboardingRequest
): Promise<HttpResponse> {
  const principal = requirePrincipal(req);
  const doctorId = requireUuid(parseJsonBody(req), 'doctorId');
  return respondOk(await connectDoctor(deps, principal, doctorId));
}
