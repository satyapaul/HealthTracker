/**
 * AuditWriter backed by the append-only `audit_auth_events` table (V27).
 *
 * - INSERT only (the app role has SELECT + INSERT; no UPDATE/DELETE path).
 * - Pre-auth events (OTP send) have no user, so the insert policy allows any
 *   session; no RLS context is needed or applied.
 * - No PHI: the caller supplies opaque ids, a hashed subject ref and non-PHI
 *   detail only. Nothing is logged here.
 */
import { assertNotPrivileged, type Pool } from '@postopcare/common';
import type { AuditWriter, AuthAuditEvent } from '../ports/audit';
export function makePgAuditWriter(pool: Pool): AuditWriter {
  let check: Promise<void> | null = null;
  const ensureNotPrivileged = async (): Promise<void> => {
    check ??= assertNotPrivileged(pool).catch((err: unknown) => {
      check = null;
      throw err;
    });
    await check;
  };
  return {
    async write(event: AuthAuditEvent): Promise<void> {
      await ensureNotPrivileged();
      await pool.query(
        `INSERT INTO audit_auth_events (event_type, user_id, subject_ref, occurred_at, detail)
         VALUES ($1, $2, $3, $4, $5::jsonb)`,
        [
          event.eventType,
          event.userId ?? null,
          event.subjectRef ?? null,
          event.occurredAt,
          JSON.stringify(event.detail ?? {}),
        ]
      );
    },
  };
}
