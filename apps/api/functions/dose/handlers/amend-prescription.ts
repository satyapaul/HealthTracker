/**
 * PUT /followup/rows/{id}/prescription — doctor amends the prescribed doses of a
 * reviewed row. 200 with { rowId, status, doctorPrescribedDoses, doseChanges }.
 */
import type { DoseDeps } from '../deps';
import type { DoseRequest } from '../http';
import { AppError, respondOk, type HttpResponse } from '../envelope';
import { parseJsonBody, requirePrincipal, optionalString } from '../http';
import { parseDoses } from '../doses';
import { amendPrescription } from '../services/review-service';
export async function handleAmendPrescription(
  deps: DoseDeps,
  req: DoseRequest
): Promise<HttpResponse> {
  const principal = requirePrincipal(req);
  const id = req.pathParams.id;
  if (!id || id.trim() === '') {
    throw new AppError('VALIDATION_ERROR', "Path parameter 'id' is required", { field: 'id' });
  }
  const body = parseJsonBody(req);
  const result = await amendPrescription(deps, principal, id.trim(), {
    doctorPrescribedDoses: parseDoses(body.doctorPrescribedDoses),
    doseChangeReason: optionalString(body, 'doseChangeReason'),
  });
  return respondOk(result);
}
