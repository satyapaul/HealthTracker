/**
 * Shared PostgreSQL client helpers (node-postgres) for every API domain.
 *
 * Why this exists: each domain's DbPort adapter needs the same three things —
 * a pooled connection, a transaction boundary, and the RLS session context
 * applied INSIDE that transaction. Centralising them here means no domain
 * hand-rolls `SET`/`set_config` (conventions.md) and the context can never be
 * applied outside a transaction (where `set_config(..., true)` would be lost).
 *
 * The application MUST connect as the least-privilege `postopcare_app` role.
 * A superuser (e.g. the Flyway/master user) bypasses RLS, which would silently
 * defeat every policy — {@link assertNotPrivileged} guards against that.
 */
import { Pool, type PoolClient, type PoolConfig } from 'pg';
import { applyRlsContext, type QueryRunner, type RlsContext } from './rls';

export type { Pool, PoolClient } from 'pg';

/**
 * Build a connection pool. Pass either a `connectionString` or discrete fields.
 * Credentials come from the caller (env / Secrets Manager) — never hardcoded.
 */
export function createPool(config: PoolConfig): Pool {
  return new Pool({ max: 5, idleTimeoutMillis: 30_000, ...config });
}

/** Adapt a pg client to the structural {@link QueryRunner} the RLS helper uses. */
export function asQueryRunner(client: PoolClient): QueryRunner {
  return {
    query: (sql: string, params: unknown[]) => client.query(sql, params as unknown[]),
  };
}

/**
 * Run `fn` in a single transaction on one pooled connection: BEGIN -> fn ->
 * COMMIT, or ROLLBACK + rethrow on error. The connection is always released.
 * `fn` receives the client so it can run queries and call {@link setRlsContext}.
 */
export async function withTransaction<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Ignore rollback failure; surface the original error.
    }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Apply the RLS context (app.current_user_id / app.current_role /
 * app.current_patient_id) to an OPEN transaction. Values are bound as
 * parameters via `set_config(name, $1, true)` — see rls.ts.
 */
export async function setRlsContext(client: PoolClient, ctx: RlsContext): Promise<void> {
  await applyRlsContext(asQueryRunner(client), ctx);
}

/** Convenience: a transaction with the RLS context already applied. */
export async function withRlsTransaction<T>(
  pool: Pool,
  ctx: RlsContext,
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  return withTransaction(pool, async (client) => {
    await setRlsContext(client, ctx);
    return fn(client);
  });
}

/**
 * Fail fast if the pool's role would bypass RLS (superuser or BYPASSRLS).
 * Call once at start-up so a mis-configured connection string can never make
 * the application silently ignore every row-level policy.
 */
export async function assertNotPrivileged(pool: Pool): Promise<void> {
  const { rows } = await pool.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
    'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user'
  );
  const row = rows[0];
  if (!row || row.rolsuper || row.rolbypassrls) {
    throw new Error(
      'Database role bypasses row-level security; connect as the least-privilege app role'
    );
  }
}

/**
 * Thrown by {@link assertAccountActive} when the session user's account is not
 * `active` (pending_review, rejected, pending_verification, disabled, or no user
 * row at all). Carries only the opaque status string — no PHI.
 */
export class AccountStatusError extends Error {
  readonly accountStatus: string;
  constructor(accountStatus: string) {
    super('Account is not active');
    this.name = 'AccountStatusError';
    this.accountStatus = accountStatus;
  }
}

/**
 * API-layer account-status gate (defence in depth beside the V31 restrictive RLS
 * policies). Call right after {@link setRlsContext} inside the transaction.
 * Reads the session user's own status via `app_session_user_status()`; anything
 * other than `active` (including a missing user row) throws.
 */
export async function assertAccountActive(client: PoolClient): Promise<void> {
  const { rows } = await client.query<{ s: string | null }>(
    'SELECT app_session_user_status() AS s'
  );
  const status = rows[0]?.s ?? null;
  if (status !== 'active') throw new AccountStatusError(status ?? 'unknown');
}

/** The session user's own account status (null when there is no user row). */
export async function getAccountStatus(client: PoolClient): Promise<string | null> {
  const { rows } = await client.query<{ s: string | null }>(
    'SELECT app_session_user_status() AS s'
  );
  return rows[0]?.s ?? null;
}
