/**
 * Thin HTTP request shape for the in-app notification endpoints. Behind the
 * WP 1.2 authorizer; the principal is read from the authorizer context.
 */
import { AppError } from './envelope';
export type UserRole = 'patient' | 'caregiver' | 'doctor' | 'admin';
export interface Principal {
  userId: string;
  role: UserRole;
  patientId?: string | null;
}
export interface NotificationRequest {
  method: string;
  path: string;
  headers: Record<string, string | undefined>;
  body: string | null;
  principal: Principal | null;
  pathParams: Record<string, string | undefined>;
  query: Record<string, string | undefined>;
}
const VALID_ROLES: readonly UserRole[] = ['patient', 'caregiver', 'doctor', 'admin'];
export function requirePrincipal(req: NotificationRequest): Principal {
  const p = req.principal;
  if (
    !p ||
    typeof p.userId !== 'string' ||
    p.userId.length === 0 ||
    !(VALID_ROLES as readonly string[]).includes(p.role)
  ) {
    throw new AppError('UNAUTHENTICATED', 'Authentication required');
  }
  return p;
}
