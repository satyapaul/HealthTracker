/**
 * PostgreSQL adapter for the auth DbPort (node-postgres via the shared
 * `@postopcare/common` client). Replaces the not-wired stub.
 *
 * - Every statement is parameterized; no value is ever interpolated into SQL.
 * - The RLS session context is applied through the shared helper
 *   (`setRlsContext`), never hand-rolled `SET` statements (conventions.md).
 * - The pool MUST connect as the least-privilege `postopcare_app` role. This is
 *   verified once, lazily, on first use ({@link assertNotPrivileged}) so a
 *   superuser connection string fails loudly instead of silently bypassing RLS.
 *
 * Note: the four auth tables (users, auth_identities, auth_sessions,
 * otp_challenges) have FORCE RLS (V17) and the app role has no direct access to
 * them beyond reading its own users row. Every operation below goes through a
 * narrow SECURITY DEFINER function (`auth_*`), which takes only the identifiers
 * it needs and returns only the columns this domain uses.
 */
import {
  assertNotPrivileged,
  normalizeAuthContextAllowingUnlinkedPatient,
  setRlsContext,
  withTransaction,
  type Pool,
  type PoolClient,
} from '@postopcare/common';
import type {
  AuthIdentityRecord,
  AuthProvider,
  AuthRepository,
  DbPort,
  NewIdentityInput,
  NewSessionInput,
  NewUserInput,
  OtpChallengeRecord,
  SessionContext,
  UserRecord,
} from '../ports/db';

interface UserRow {
  id: string;
  role: UserRecord['role'];
  display_name: string;
  email: string | null;
  phone_number: string | null;
  status: UserRecord['status'];
  linked_patient_id: string | null;
}

function toUser(r: UserRow): UserRecord {
  return {
    id: r.id,
    role: r.role,
    displayName: r.display_name,
    email: r.email,
    phoneNumber: r.phone_number,
    status: r.status,
    linkedPatientId: r.linked_patient_id,
  };
}

interface IdentityRow {
  id: string;
  user_id: string;
  provider: AuthProvider;
  provider_subject: string;
}
function toIdentity(r: IdentityRow): AuthIdentityRecord {
  return {
    id: r.id,
    userId: r.user_id,
    provider: r.provider,
    providerSubject: r.provider_subject,
  };
}
class PgAuthRepository implements AuthRepository {
  constructor(private readonly client: PoolClient) {}

  async setSessionContext(ctx: SessionContext): Promise<void> {
    // A brand-new SMS/OAuth user is a 'patient' with no linked chart yet, which
    // the strict normalizeAuthorizerContext rejects. This named opt-in is the
    // ONLY place that allows it (guarded by a test); it stays fail-closed.
    await setRlsContext(
      this.client,
      normalizeAuthContextAllowingUnlinkedPatient({
        userId: ctx.userId,
        role: ctx.role,
        patientId: ctx.patientId ?? null,
      })
    );
  }

  async findIdentity(
    provider: AuthProvider,
    providerSubject: string
  ): Promise<AuthIdentityRecord | null> {
    const { rows } = await this.client.query('SELECT * FROM auth_find_identity($1, $2)', [
      provider,
      providerSubject,
    ]);
    return rows[0] ? toIdentity(rows[0]) : null;
  }
  async findUserById(userId: string): Promise<UserRecord | null> {
    const { rows } = await this.client.query('SELECT * FROM auth_find_user_by_id($1)', [userId]);
    return rows[0] ? toUser(rows[0]) : null;
  }
  async findUserByEmail(email: string): Promise<UserRecord | null> {
    // users.email is CITEXT, so this comparison is case-insensitive.
    const { rows } = await this.client.query('SELECT * FROM auth_find_user_by_email($1)', [email]);
    return rows[0] ? toUser(rows[0]) : null;
  }
  async createUser(input: NewUserInput): Promise<UserRecord> {
    // auth_signup_user only creates patient/doctor accounts in pending_review
    // (and a placeholder chart for patients); callers cannot mint another role
    // or an active account through it. Fail loudly if the service ever asks.
    if (
      (input.role !== 'patient' && input.role !== 'doctor') ||
      input.status !== 'pending_review'
    ) {
      throw new Error('createUser: only pending_review patient/doctor users can be created');
    }
    const { rows } = await this.client.query('SELECT * FROM auth_signup_user($1, $2, $3, $4, $5)', [
      input.id,
      input.role,
      input.displayName,
      input.email,
      input.phoneNumber,
    ]);
    return toUser(rows[0]);
  }
  async createIdentity(input: NewIdentityInput): Promise<AuthIdentityRecord> {
    const { rows } = await this.client.query(
      'SELECT * FROM auth_create_identity($1, $2, $3, $4, $5)',
      [input.id, input.userId, input.provider, input.providerSubject, input.emailFromProvider]
    );
    return toIdentity(rows[0]);
  }
  async updateLastLogin(userId: string, at: Date): Promise<void> {
    await this.client.query('SELECT auth_touch_last_login($1, $2)', [userId, at]);
  }
  async createSession(input: NewSessionInput): Promise<void> {
    await this.client.query('SELECT auth_create_session($1, $2, $3)', [
      input.id,
      input.userId,
      input.expiresAt,
    ]);
  }
  async revokeSessionsForUser(userId: string, at: Date): Promise<number> {
    const { rows } = await this.client.query('SELECT auth_revoke_sessions($1, $2) AS n', [
      userId,
      at,
    ]);
    return rows[0]?.n ?? 0;
  }
  async insertOtpChallenge(input: {
    id: string;
    phoneNumber: string;
    otpHash: string;
    expiresAt: Date;
  }): Promise<void> {
    await this.client.query('SELECT auth_otp_insert($1, $2, $3, $4)', [
      input.id,
      input.phoneNumber,
      input.otpHash,
      input.expiresAt,
    ]);
  }
  async findOtpChallenge(challengeId: string): Promise<OtpChallengeRecord | null> {
    // A malformed id can never match a uuid column; treat it as "unknown"
    // rather than letting Postgres raise an invalid-uuid error.
    if (!isUuid(challengeId)) return null;
    const { rows } = await this.client.query('SELECT * FROM auth_otp_find($1)', [challengeId]);
    const r = rows[0];
    return r
      ? {
          id: r.id,
          phoneNumber: r.phone_number,
          otpHash: r.otp_hash,
          expiresAt: r.expires_at,
          attempts: r.attempts,
          verifiedAt: r.verified_at,
        }
      : null;
  }
  async incrementOtpAttempts(challengeId: string): Promise<number> {
    const { rows } = await this.client.query('SELECT auth_otp_increment_attempts($1) AS n', [
      challengeId,
    ]);
    return rows[0]?.n ?? 0;
  }
  async invalidateOtpChallenge(challengeId: string): Promise<void> {
    // The table has no "invalidated" flag; a spent challenge is simply removed.
    await this.client.query('SELECT auth_otp_invalidate($1)', [challengeId]);
  }
  async markOtpVerified(challengeId: string, at: Date): Promise<void> {
    await this.client.query('SELECT auth_otp_mark_verified($1, $2)', [challengeId, at]);
  }
}
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

/** Build the auth DbPort over a pool that connects as the app role. */
export function makePgDbPort(pool: Pool): DbPort {
  let privilegeCheck: Promise<void> | null = null;
  return {
    async transaction<T>(fn: (repo: AuthRepository) => Promise<T>): Promise<T> {
      // Verify once that the connection is NOT a superuser / BYPASSRLS role.
      // Reset on failure so a transient connection error is retried, while a
      // genuinely privileged role keeps failing loudly on every request.
      privilegeCheck ??= assertNotPrivileged(pool).catch((err: unknown) => {
        privilegeCheck = null;
        throw err;
      });
      await privilegeCheck;
      return withTransaction(pool, (client) => fn(new PgAuthRepository(client)));
    },
  };
}
