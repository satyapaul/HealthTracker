/**
 * Connection helpers for the integration tests.
 *
 * Two roles on purpose:
 *   - `adminPool` connects as the migration/master user (a SUPERUSER, so it
 *     bypasses RLS). It is used ONLY to seed and clean up fixtures.
 *   - `appPool` connects as `postopcare_app`, the least-privilege role the real
 *     application uses. Every assertion about access control goes through this
 *     pool, because only a non-superuser is actually subject to RLS.
 *
 * Defaults match docker-compose.yml (throwaway local credentials). Override with
 * PG_ADMIN_URL / PG_APP_URL / REDIS_URL.
 */
import { createPool, type Pool } from '@postopcare/common';

export const ADMIN_URL =
  process.env.PG_ADMIN_URL ??
  'postgres://postopcare_master:local-dev-only@localhost:5432/postopcare';
export const APP_URL =
  process.env.PG_APP_URL ?? 'postgres://postopcare_app:local-dev-only@localhost:5432/postopcare';
export const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';

/** The system-seeded Virtual Hospital (V8) — a valid engagement hospital. */
export const VIRTUAL_HOSPITAL_ID = '00000000-0000-0000-0000-000000000000';

export function makeAdminPool(): Pool {
  return createPool({ connectionString: ADMIN_URL, max: 2 });
}

export function makeAppPool(max = 4): Pool {
  return createPool({ connectionString: APP_URL, max });
}

/** Run a query on a pool and return just the rows. */
export async function rows<T = Record<string, unknown>>(
  pool: Pool,
  sql: string,
  params: unknown[] = []
): Promise<T[]> {
  const res = await pool.query(sql, params);
  return res.rows as T[];
}
