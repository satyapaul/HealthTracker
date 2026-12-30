/**
 * Admin onboarding-review endpoints:
 *   GET  /admin/onboarding/queue?status=pending_review|rejected
 *   POST /admin/onboarding/{userId}/approve
 *   POST /admin/onboarding/{userId}/reject   { reason }
 */
import type { AdminDeps } from '../deps';
import type { AdminRequest } from '../http';
import { AppError, respondOk, type HttpResponse } from '../envelope';
import { parseJsonBody, requireAdmin } from '../http';
import {
  MAX_REJECTION_REASON_LENGTH,
  listReviewQueue,
  reviewUser,
} from '../services/review-service';
import type { ReviewQueueStatus } from '../ports/db';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requireUserId(req: AdminRequest): string {
  const id = req.pathParams.userId;
  if (!id || !UUID_RE.test(id)) {
    throw new AppError('VALIDATION_ERROR', "Path parameter 'userId' must be a UUID", {
      field: 'userId',
    });
  }
  return id;
}

export async function handleListReviewQueue(
  deps: AdminDeps,
  req: AdminRequest
): Promise<HttpResponse> {
  const principal = requireAdmin(req);
  const status = req.query.status ?? 'pending_review';
  if (status !== 'pending_review' && status !== 'rejected') {
    throw new AppError('VALIDATION_ERROR', "Query 'status' must be pending_review or rejected", {
      field: 'status',
    });
  }
  const items = await listReviewQueue(deps, principal, status as ReviewQueueStatus);
  return respondOk({ items });
}

export async function handleApproveUser(deps: AdminDeps, req: AdminRequest): Promise<HttpResponse> {
  const principal = requireAdmin(req);
  const userId = requireUserId(req);
  return respondOk(await reviewUser(deps, principal, userId, 'approve', null));
}

export async function handleRejectUser(deps: AdminDeps, req: AdminRequest): Promise<HttpResponse> {
  const principal = requireAdmin(req);
  const userId = requireUserId(req);
  const body = parseJsonBody(req);
  const raw = body.reason;
  const reason = typeof raw === 'string' ? raw.trim() : '';
  if (reason === '') {
    throw new AppError('VALIDATION_ERROR', 'A rejection reason is required', { field: 'reason' });
  }
  if (reason.length > MAX_REJECTION_REASON_LENGTH) {
    throw new AppError(
      'VALIDATION_ERROR',
      `The reason must be at most ${MAX_REJECTION_REASON_LENGTH} characters`,
      { field: 'reason' }
    );
  }
  return respondOk(await reviewUser(deps, principal, userId, 'reject', reason));
}
