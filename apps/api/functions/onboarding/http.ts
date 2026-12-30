/**
 * Thin HTTP request shape + helpers for the onboarding domain. These routes sit
 * behind the WP 1.2 authorizer; the principal is read from the authorizer
 * context.
 */
import { AppError } from './envelope';

export type UserRole = 'patient' | 'caregiver' | 'doctor' | 'admin';

export interface Principal {
  userId: string;
  role: UserRole;
  patientId?: string | null;
}

export interface OnboardingRequest {
  method: string;
  path: string;
  headers: Record<string, string | undefined>;
  body: string | null;
  principal: Principal | null;
  pathParams: Record<string, string | undefined>;
  query: Record<string, string | undefined>;
}

const VALID_ROLES: readonly UserRole[] = ['patient', 'caregiver', 'doctor', 'admin'];

function isUserRole(value: unknown): value is UserRole {
  return typeof value === 'string' && (VALID_ROLES as readonly string[]).includes(value);
}

/** Require an authenticated principal with a recognized role, else 401. */
export function requirePrincipal(req: OnboardingRequest): Principal {
  const p = req.principal;
  if (!p || typeof p.userId !== 'string' || p.userId.length === 0 || !isUserRole(p.role)) {
    throw new AppError('UNAUTHENTICATED', 'Authentication required');
  }
  return p;
}

/** Parse the JSON body as an object, else VALIDATION_ERROR. */
export function parseJsonBody(req: OnboardingRequest): Record<string, unknown> {
  if (!req.body) throw new AppError('VALIDATION_ERROR', 'Request body is required');
  let parsed: unknown;
  try {
    parsed = JSON.parse(req.body);
  } catch {
    throw new AppError('VALIDATION_ERROR', 'Request body must be valid JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new AppError('VALIDATION_ERROR', 'Request body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function requireUuid(body: Record<string, unknown>, field: string): string {
  const value = body[field];
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    throw new AppError('VALIDATION_ERROR', `Field '${field}' must be a UUID`, { field });
  }
  return value;
}

/** Trimmed string with a length range, else VALIDATION_ERROR. */
export function requireText(
  body: Record<string, unknown>,
  field: string,
  min: number,
  max: number
): string {
  const value = body[field];
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (trimmed.length < min || trimmed.length > max) {
    throw new AppError('VALIDATION_ERROR', `Field '${field}' must be ${min}-${max} characters`, {
      field,
    });
  }
  return trimmed;
}
