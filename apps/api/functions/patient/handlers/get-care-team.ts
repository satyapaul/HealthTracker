/**
 * GET /patients/{id}/care-team — doctors on a patient's care team.
 * RLS scopes the chart; a chart the caller cannot see returns 404.
 */
import type { PatientDeps } from '../deps';
import type { PatientRequest } from '../http';
import { AppError, respondOk, type HttpResponse } from '../envelope';
import { requirePrincipal } from '../http';
import { getCareTeam } from '../services/patient-service';

export async function handleGetCareTeam(
  deps: PatientDeps,
  req: PatientRequest
): Promise<HttpResponse> {
  const principal = requirePrincipal(req);
  const id = req.pathParams.id;
  if (!id || id.trim() === '') {
    throw new AppError('VALIDATION_ERROR', "Path parameter 'id' is required", { field: 'id' });
  }
  const doctors = await getCareTeam(deps, principal, id.trim());
  return respondOk({ doctors });
}
