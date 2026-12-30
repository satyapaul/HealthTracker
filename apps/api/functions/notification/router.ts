/**
 * Route dispatch for the in-app notification HTTP surface.
 */
import type { NotificationHttpDeps } from './deps';
import type { NotificationRequest } from './http';
import { AppError, respondError, type HttpResponse } from './envelope';
import { handleListNotifications, handleMarkNotificationRead } from './handlers/notifications';
type RouteHandler = (deps: NotificationHttpDeps, req: NotificationRequest) => Promise<HttpResponse>;
function normalizePath(path: string): string {
  const clean = path.replace(/\/+$/, '');
  return clean === '' ? '/' : clean;
}
function resolve(
  method: string,
  path: string
): { handler: RouteHandler; pathParams: Record<string, string> } | null {
  const m = method.toUpperCase();
  const p = normalizePath(path);
  if (p === '/notifications' && m === 'GET') {
    return { handler: handleListNotifications, pathParams: {} };
  }
  const readMatch = /^\/notifications\/([^/]+)\/read$/.exec(p);
  if (readMatch && m === 'PATCH') {
    return {
      handler: handleMarkNotificationRead,
      pathParams: { id: decodeURIComponent(readMatch[1]) },
    };
  }
  return null;
}
export async function route(
  deps: NotificationHttpDeps,
  req: NotificationRequest
): Promise<HttpResponse> {
  const routeKey = `${req.method.toUpperCase()} ${normalizePath(req.path)}`;
  try {
    const match = resolve(req.method, req.path);
    if (!match) {
      throw new AppError('NOT_FOUND', 'Unknown route');
    }
    return await match.handler(deps, { ...req, pathParams: match.pathParams });
  } catch (err) {
    if (err instanceof AppError) {
      deps.logger.warn('notification.http.error', { route: routeKey, code: err.code });
    } else {
      deps.logger.error('notification.http.unexpected', { route: routeKey });
    }
    return respondError(err);
  }
}
