/**
 * Admin review of self-signed-up patients and doctors (pending_review queue,
 * approve, reject-with-reason). Goes through the V32 admin-only SECURITY
 * DEFINER functions; the DB re-checks the admin role and the pending state.
 *
 * Logging: opaque ids and the decision only. Never names, phone numbers or the
 * rejection reason.
 */
import { DbConstraintError, DbPermissionError } from '@postopcare/common';
import { AppError } from '../envelope';
import type { AdminDeps } from '../deps';
import type { Principal } from '../http';
import {
  ReviewStateError,
  type ReviewDecision,
  type ReviewQueueItem,
  type ReviewQueueStatus,
  type SessionContext,
} from '../ports/db';

export const MAX_REJECTION_REASON_LENGTH = 500;

function adminContext(principal: Principal): SessionContext {
  return { userId: principal.userId, role: 'admin', patientId: null };
}

/** Map DB/state failures (after rollback) to 4xx; anything else is re-thrown. */
function mapReviewError(err: unknown): never {
  if (err instanceof ReviewStateError) {
    if (err.kind === 'not_found') throw new AppError('NOT_FOUND', 'User not found');
    throw new AppError('CONFLICT', 'User is not pending review');
  }
  if (err instanceof DbPermissionError) {
    throw new AppError('FORBIDDEN', 'You are not permitted to make this change');
  }
  if (err instanceof DbConstraintError && err.kind === 'invalid_input') {
    // Only reachable for an approve of a doctor with no submitted profile; the
    // decision and reason are validated before the call.
    throw new AppError('CONFLICT', 'The doctor has not submitted a profile yet');
  }
  throw err;
}

export async function listReviewQueue(
  deps: AdminDeps,
  principal: Principal,
  status: ReviewQueueStatus
): Promise<ReviewQueueItem[]> {
  return deps.db
    .transaction(async (repo) => {
      await repo.setSessionContext(adminContext(principal));
      return repo.listReviewQueue(status);
    })
    .catch(mapReviewError);
}

export async function reviewUser(
  deps: AdminDeps,
  principal: Principal,
  userId: string,
  decision: ReviewDecision,
  reason: string | null
): Promise<{ userId: string; status: string }> {
  const status = await deps.db
    .transaction(async (repo) => {
      await repo.setSessionContext(adminContext(principal));
      return repo.reviewUser(userId, decision, reason);
    })
    .catch(mapReviewError);
  deps.logger.info('admin.onboarding.reviewed', {
    adminId: principal.userId,
    userId,
    decision,
  });
  return { userId, status };
}
