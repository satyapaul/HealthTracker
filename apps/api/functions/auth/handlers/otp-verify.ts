/**
 * POST /auth/otp/verify — verify an OTP and issue a session.
 *
 * Order of checks (LLD §3.1 errors):
 *  1. challenge missing              -> VALIDATION_ERROR (400)
 *  2. already used (verified_at set) -> INVALID_OTP (401)   [single-use, spec §12]
 *  3. expired (now > expires_at)     -> OTP_EXPIRED (400)
 *  4. already at max attempts        -> invalidate -> OTP_MAX_ATTEMPTS (429)
 *  5. bcrypt mismatch                -> increment attempts -> INVALID_OTP (401)
 *     (if that increment hits max, the challenge is invalidated too)
 *  6. match                          -> mark verified, find-or-create user, session
 *
 * TRANSACTION SEMANTICS (important): the failure paths in 4 and 5 WRITE
 * (increment attempts / delete the challenge). If they threw from inside the
 * transaction callback, a real database would ROLL BACK that write and the
 * attempt counter would never advance — silently disabling the brute-force
 * limit. In-memory fakes have no transactions, so unit tests cannot see this.
 * Those paths therefore RETURN a failure value; the transaction commits; and
 * the error is thrown only AFTER the commit.
 */
import type { AuthDeps } from '../deps';
import type { AuthRequest } from '../http';
import type { OAuthProfile } from '../ports/oauth';
import type { UserRecord } from '../ports/db';
import { AppError, respondOk, type HttpResponse } from '../envelope';
import { parseJsonBody, requireString } from '../http';
import { resolveUserForIdentity } from '../services/identity';
import { issueSession, type IssuedSession } from '../services/session';

type VerifyOutcome =
  | { ok: true; user: UserRecord; session: IssuedSession; created: boolean }
  | { ok: false; error: AppError };

export async function handleOtpVerify(deps: AuthDeps, req: AuthRequest): Promise<HttpResponse> {
  const body = parseJsonBody(req);
  const challengeId = requireString(body, 'challengeId');
  const otp = requireString(body, 'otp');
  const signupRole = parseSignupRole(body);

  const now = deps.clock.now();

  const outcome = await deps.db.transaction(async (repo): Promise<VerifyOutcome> => {
    const challenge = await repo.findOtpChallenge(challengeId);
    if (!challenge) {
      // No write has happened, so throwing (and rolling back) is safe here.
      throw new AppError('VALIDATION_ERROR', 'Unknown challenge', { field: 'challengeId' });
    }

    // Single-use: a code that already produced a session must never do so again.
    if (challenge.verifiedAt) {
      throw new AppError('INVALID_OTP', 'Incorrect OTP');
    }

    if (now.getTime() > challenge.expiresAt.getTime()) {
      throw new AppError('OTP_EXPIRED', 'OTP challenge has expired');
    }

    if (challenge.attempts >= deps.config.otpMaxAttempts) {
      await repo.invalidateOtpChallenge(challengeId);
      return {
        ok: false,
        error: new AppError('OTP_MAX_ATTEMPTS', 'Maximum OTP attempts exceeded'),
      };
    }

    const matches = await deps.hasher.compare(otp, challenge.otpHash);
    if (!matches) {
      const attempts = await repo.incrementOtpAttempts(challengeId);
      if (attempts >= deps.config.otpMaxAttempts) {
        await repo.invalidateOtpChallenge(challengeId);
        return {
          ok: false,
          error: new AppError('OTP_MAX_ATTEMPTS', 'Maximum OTP attempts exceeded'),
        };
      }
      return { ok: false, error: new AppError('INVALID_OTP', 'Incorrect OTP') };
    }

    await repo.markOtpVerified(challengeId, now);

    // Find-or-create the user by phone identity (provider 'sms').
    const profile: OAuthProfile = {
      providerSubject: challenge.phoneNumber,
      email: null,
      emailVerified: false,
      displayName: challenge.phoneNumber,
      signupRole,
    };
    let resolved;
    try {
      resolved = await resolveUserForIdentity(deps, repo, 'sms', profile);
    } catch (err) {
      // The signup cap is checked before any account write. Return (not throw)
      // so the spent-OTP write above still commits; throw after the commit.
      if (err instanceof AppError && err.code === 'RATE_LIMITED') {
        return { ok: false, error: err };
      }
      throw err;
    }
    const { user, created } = resolved;
    await repo.setSessionContext({
      userId: user.id,
      role: user.role,
      patientId: user.linkedPatientId,
    });
    const session = await issueSession(deps, repo, user);
    return { ok: true, user, session, created };
  });

  // Transaction has committed (attempt counts / invalidation are durable).
  if (!outcome.ok) {
    throw outcome.error;
  }
  const result = outcome;

  await deps.audit.write({
    eventType: 'AUTH_LOGIN_OTP',
    userId: result.user.id,
    occurredAt: now.toISOString(),
    detail: { provider: 'sms' },
  });

  if (result.created) {
    await deps.audit.write({
      eventType: 'AUTH_SIGNUP',
      userId: result.user.id,
      occurredAt: now.toISOString(),
      detail: { provider: 'sms', role: result.user.role },
    });
  }
  deps.logger.info('auth.login.success', { provider: 'sms', userId: result.user.id });

  return respondOk({
    sessionToken: result.session.sessionToken,
    expiresAt: result.session.expiresAt,
    user: {
      id: result.user.id,
      role: result.user.role,
      displayName: result.user.displayName,
      status: result.user.status,
    },
  });
}

/**
 * Optional `signupRole`: only patient or doctor may self-sign-up. Caregiver and
 * admin (or anything else) are rejected. Ignored later for an existing identity.
 */
function parseSignupRole(body: Record<string, unknown>): 'patient' | 'doctor' | undefined {
  const raw = body.signupRole;
  if (raw === undefined || raw === null) return undefined;
  if (raw === 'patient' || raw === 'doctor') return raw;
  throw new AppError('VALIDATION_ERROR', "Field 'signupRole' must be 'patient' or 'doctor'", {
    field: 'signupRole',
  });
}
