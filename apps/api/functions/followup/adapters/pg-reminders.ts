/**
 * PostgreSQL ReminderCanceller (WP 4.2): when a patient submits a follow-up row,
 * cancel the pending reminders of their next scheduled `follow_up` milestone and
 * link + complete that milestone.
 *
 * Runs under the trusted system admin context: patients have only SELECT on
 * milestones / reminder_schedules (V10), so the patient session cannot write
 * them. Parameterized SQL only; no PHI is read or logged.
 */
import { assertNotPrivileged, setRlsContext, withTransaction, type Pool } from '@postopcare/common';
import type { ReminderCanceller, ReminderCancellation } from '../ports/reminders';
/** Seeded by V8: the well-known system admin account. */
const SYSTEM_USER_ID = '00000000-0000-0000-0000-000000000001';
export function makePgReminderCanceller(pool: Pool): ReminderCanceller {
  let check: Promise<void> | null = null;
  const ensureNotPrivileged = async (): Promise<void> => {
    check ??= assertNotPrivileged(pool).catch((err: unknown) => {
      check = null;
      throw err;
    });
    await check;
  };
  return {
    async cancelPendingForFollowup(
      patientId: string,
      followUpRowId: string
    ): Promise<ReminderCancellation> {
      await ensureNotPrivileged();
      return withTransaction(pool, async (client) => {
        await setRlsContext(client, { userId: SYSTEM_USER_ID, role: 'admin', patientId: null });
        const { rows } = await client.query<{ id: string }>(
          `SELECT id FROM milestones
            WHERE patient_id = $1 AND type = 'follow_up' AND status = 'scheduled'
            ORDER BY due_date, id LIMIT 1 FOR UPDATE`,
          [patientId]
        );
        const milestone = rows[0];
        if (!milestone) return { milestoneId: null, cancelledCount: 0 };
        const cancelled = await client.query(
          `UPDATE reminder_schedules SET status = 'cancelled'
            WHERE milestone_id = $1 AND status = 'pending'`,
          [milestone.id]
        );
        await client.query(
          `UPDATE milestones
              SET status = 'completed', completed_at = now(), linked_follow_up_row_id = $2
            WHERE id = $1`,
          [milestone.id, followUpRowId]
        );
        return { milestoneId: milestone.id, cancelledCount: cancelled.rowCount ?? 0 };
      });
    },
  };
}
