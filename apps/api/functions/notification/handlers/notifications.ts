/**
 * GET /notifications            — the signed-in user's in-app notifications.
 * PATCH /notifications/{id}/read — mark one of the user's own notifications read.
 */
import type { NotificationHttpDeps } from '../deps';
import type { NotificationRequest, Principal } from '../http';
import { AppError, respondOk, type HttpResponse } from '../envelope';
import { requirePrincipal } from '../http';
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
function sessionContext(p: Principal) {
  if (p.role === 'patient' || p.role === 'caregiver') {
    const patientId =
      typeof p.patientId === 'string' && p.patientId.length > 0 ? p.patientId : null;
    if (patientId === null) throw new AppError('FORBIDDEN', 'No patient linked to this account');
    return { userId: p.userId, role: p.role, patientId };
  }
  return { userId: p.userId, role: p.role, patientId: null };
}
export async function handleListNotifications(
  deps: NotificationHttpDeps,
  req: NotificationRequest
): Promise<HttpResponse> {
  const principal = requirePrincipal(req);
  const ctx = sessionContext(principal);
  const raw = req.query.limit;
  let limit = DEFAULT_LIMIT;
  if (raw !== undefined && raw !== '') {
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1) {
      throw new AppError('VALIDATION_ERROR', "Query 'limit' must be a positive integer", {
        field: 'limit',
      });
    }
    limit = Math.min(n, MAX_LIMIT);
  }
  const notifications = await deps.db.transaction(async (repo) => {
    await repo.setSessionContext(ctx);
    return repo.listForUser(principal.userId, limit);
  });
  return respondOk({
    notifications,
    unreadCount: notifications.filter((n) => n.readAt === null).length,
  });
}
export async function handleMarkNotificationRead(
  deps: NotificationHttpDeps,
  req: NotificationRequest
): Promise<HttpResponse> {
  const principal = requirePrincipal(req);
  const ctx = sessionContext(principal);
  const id = req.pathParams.id;
  if (!id || id.trim() === '') {
    throw new AppError('VALIDATION_ERROR', "Path parameter 'id' is required", { field: 'id' });
  }
  const at = deps.clock.now().toISOString();
  const notification = await deps.db.transaction(async (repo) => {
    await repo.setSessionContext(ctx);
    return repo.markRead(principal.userId, id.trim(), at);
  });
  if (!notification) {
    throw new AppError('NOT_FOUND', 'Notification not found');
  }
  return respondOk({ notification });
}
