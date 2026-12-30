import type { ReactNode } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { useSession } from './useSession';
import type { UserRole } from '../api/types';
import type { SessionInfo } from '../api/session';

/** SPA route for the sign-up application screen (not an API path prefix). */
export const APPLICATION_PATH = '/application';

export interface RequireAuthProps {
  /** Roles allowed to view this route group. */
  roles: UserRole[];
  /** The application screen itself: reachable while pending or rejected. */
  allowPending?: boolean;
  children: ReactNode;
}

/**
 * Route guard. Redirects unauthenticated users to the welcome screen, sends an
 * authenticated user whose role is not permitted to their own portal, and keeps
 * users whose application is pending or rejected on the application screen.
 * This is a UX gate only — the API + RLS are the real authorization boundary.
 */
export function RequireAuth({ roles, allowPending = false, children }: RequireAuthProps) {
  const session = useSession();
  const location = useLocation();
  if (!session) {
    return <Navigate to="/welcome" replace state={{ from: location.pathname }} />;
  }
  if (!roles.includes(session.role)) {
    return <Navigate to={homePathForRole(session.role, session.accountStatus)} replace />;
  }
  if (session.accountStatus && !allowPending) {
    return <Navigate to={APPLICATION_PATH} replace />;
  }
  return <>{children}</>;
}

/** The landing route for each role (the application screen while not yet approved). */
export function homePathForRole(
  role: UserRole,
  accountStatus?: SessionInfo['accountStatus']
): string {
  if (accountStatus && (role === 'patient' || role === 'doctor')) return APPLICATION_PATH;
  switch (role) {
    case 'doctor':
      return '/doctor';
    case 'admin':
      return '/admin';
    default:
      return '/app/home';
  }
}
