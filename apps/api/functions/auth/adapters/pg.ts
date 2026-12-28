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
 * Note: the auth tables (users, auth_identities, auth_sessions, otp_challenges)
 * carry no RLS today — login must read them before any user context exists — so
 * correctness here does not depend on the session context. We still apply it
 * once known, so later RLS tables touched in the same transaction are scoped.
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

const USER_COLUMNS = 'id, role, display_name, email, phone_number, status, linked_patient_id';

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
    const { rows } = await this.client.query(
      `SELECT id, user_id, provider, provider_subject
         FROM auth_identities WHERE provider = $1 AND provider_subject = $2`,
      [provider, providerSubject]
    );
    const r = rows[0];
    return r
      ? {
          id: r.id,
          userId: r.user_id,
          provider: r.provider,
          providerSubject: r.provider_subject,
        }
      : null;
  }

  async findUserById(userId: string): Promise<UserRecord | null> {
    const { rows } = await this.client.query(`SELECT ${USER_COLUMNS} FROM users WHERE id = $1`, [
      userId,
    ]);
    return rows[0] ? toUser(rows[0]) : null;
  }

  async findUserByEmail(email: string): Promise<UserRecord | null> {
    // users.email is CITEXT, so this comparison is case-insensitive.
    const { rows } = await this.client.query(`SELECT ${USER_COLUMNS} FROM users WHERE email = $1`, [
      email,
    ]);
    return rows[0] ? toUser(rows[0]) : null;
  }

  async createUser(input: NewUserInput): Promise<UserRecord> {
    const { rows } = await this.client.query(
      `INSERT INTO users (id, role, display_name, email, phone_number, status)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING ${USER_COLUMNS}`,
      [input.id, input.role, input.displayName, input.email, input.phoneNumber, input.status]
    );
    return toUser(rows[0]);
  }

  async createIdentity(input: NewIdentityInput): Promise<AuthIdentityRecord> {
    const { rows } = await this.client.query(
      `INSERT INTO auth_identities (id, user_id, provider, provider_subject, email_from_provider)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, user_id, provider, provider_subject`,
      [input.id, input.userId, input.provider, input.providerSubject, input.emailFromProvider]
    );
    const r = rows[0];
    return {
      id: r.id,
      userId: r.user_id,
      provider: r.provider,
      providerSubject: r.provider_subject,
    };
  }

  async updateLastLogin(userId: string, at: Date): Promise<void> {
    await this.client.query('UPDATE users SET last_login_at = $2 WHERE id = $1', [userId, at]);
  }

  async createSession(input: NewSessionInput): Promise<void> {
    await this.client.query(
      'INSERT INTO auth_sessions (id, user_id, expires_at) VALUES ($1, $2, $3)',
      [input.id, input.userId, input.expiresAt]
    );
  }

  async revokeSessionsForUser(userId: string, at: Date): Promise<number> {
    const res = await this.client.query(
      'UPDATE auth_sessions SET revoked_at = $2 WHERE user_id = $1 AND revoked_at IS NULL',
      [userId, at]
    );
    return res.rowCount ?? 0;
  }

  async insertOtpChallenge(input: {
    id: string;
    phoneNumber: string;
    otpHash: string;
    expiresAt: Date;
  }): Promise<void> {
    await this.client.query(
      `INSERT INTO otp_challenges (id, phone_number, otp_hash, expires_at)
       VALUES ($1, $2, $3, $4)`,
      [input.id, input.phoneNumber, input.otpHash, input.expiresAt]
    );
  }

  async findOtpChallenge(challengeId: string): Promise<OtpChallengeRecord | null> {
    // A malformed id can never match a uuid column; treat it as "unknown"
    // rather than letting Postgres raise an invalid-uuid error.
    if (!isUuid(challengeId)) return null;
    const { rows } = await this.client.query(
      `SELECT id, phone_number, otp_hash, expires_at, attempts, verified_at
         FROM otp_challenges WHERE id = $1`,
      [challengeId]
    );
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
    const { rows } = await this.client.query(
      'UPDATE otp_challenges SET attempts = attempts + 1 WHERE id = $1 RETURNING attempts',
      [challengeId]
    );
    return rows[0]?.attempts ?? 0;
  }

  async invalidateOtpChallenge(challengeId: string): Promise<void> {
    // The table has no "invalidated" flag; a spent challenge is simply removed.
    await this.client.query('DELETE FROM otp_challenges WHERE id = $1', [challengeId]);
  }

  async markOtpVerified(challengeId: string, at: Date): Promise<void> {
    await this.client.query('UPDATE otp_challenges SET verified_at = $2 WHERE id = $1', [
      challengeId,
      at,
    ]);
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
