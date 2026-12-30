/**
 * Route dispatch for the onboarding domain. Maps thrown AppErrors to the
 * standard error envelope.
 */
import type { OnboardingDeps } from './deps';
import type { OnboardingRequest } from './http';
import { AppError, respondError, type HttpResponse } from './envelope';
import {
  handleConnectDoctor,
  handleGetStatus,
  handleListHospitals,
  handlePutDoctorProfile,
  handleReapply,
  handleSearchDoctors,
} from './handlers/onboarding';

type RouteHandler = (deps: OnboardingDeps, req: OnboardingRequest) => Promise<HttpResponse>;

function normalizePath(path: string): string {
  const clean = path.replace(/\/+$/, '');
  return clean === '' ? '/' : clean;
}

const ROUTES: Record<string, Record<string, RouteHandler>> = {
  '/onboarding/status': { GET: handleGetStatus },
  '/onboarding/hospitals': { GET: handleListHospitals },
  '/onboarding/doctor-profile': { PUT: handlePutDoctorProfile },
  '/onboarding/reapply': { POST: handleReapply },
  '/onboarding/doctors': { GET: handleSearchDoctors },
  '/onboarding/connect-doctor': { POST: handleConnectDoctor },
};

export async function route(deps: OnboardingDeps, req: OnboardingRequest): Promise<HttpResponse> {
  const path = normalizePath(req.path);
  const routeKey = `${req.method.toUpperCase()} ${path}`;
  try {
    const handler = Object.prototype.hasOwnProperty.call(ROUTES, path)
      ? ROUTES[path][req.method.toUpperCase()]
      : undefined;
    if (!handler) throw new AppError('NOT_FOUND', 'Unknown route');
    return await handler(deps, req);
  } catch (err) {
    if (err instanceof AppError) {
      deps.logger.warn('onboarding.request.error', { route: routeKey, code: err.code });
    } else {
      deps.logger.error('onboarding.request.unexpected', { route: routeKey });
    }
    return respondError(err);
  }
}
