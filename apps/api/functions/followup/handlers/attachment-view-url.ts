/**
 * GET /followup/rows/{id}/attachments/{attachmentId}/url[?disposition=attachment]
 * — short-lived signed URL to view/download a clean lab report. The URL is a
 * bearer capability: it is returned in the body, never logged.
 */
import type { FollowupDeps } from '../deps';
import type { FollowupRequest } from '../http';
import { AppError, respondOk, type HttpResponse } from '../envelope';
import { requirePrincipal } from '../http';
import { getAttachmentViewUrl } from '../services/attachment-service';
export async function handleAttachmentViewUrl(
  deps: FollowupDeps,
  req: FollowupRequest
): Promise<HttpResponse> {
  const principal = requirePrincipal(req);
  const id = req.pathParams.id?.trim();
  const attachmentId = req.pathParams.attachmentId?.trim();
  if (!id) {
    throw new AppError('VALIDATION_ERROR', "Path parameter 'id' is required", { field: 'id' });
  }
  if (!attachmentId) {
    throw new AppError('VALIDATION_ERROR', "Path parameter 'attachmentId' is required", {
      field: 'attachmentId',
    });
  }
  const raw = req.query.disposition;
  if (raw !== undefined && raw !== 'inline' && raw !== 'attachment') {
    throw new AppError('VALIDATION_ERROR', "disposition must be 'inline' or 'attachment'", {
      field: 'disposition',
    });
  }
  const result = await getAttachmentViewUrl(deps, principal, id, attachmentId, raw ?? 'inline');
  return respondOk(result);
}
