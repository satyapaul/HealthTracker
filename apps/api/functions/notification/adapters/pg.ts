/**
 * PostgreSQL adapters for the notification domain.
 *
 * - Dispatcher (`DbTransactor`): runs under the trusted system admin context.
 *   Target users are resolved with the V29 `care_team_user_ids` definer function
 *   (users is self-read only). Local channels: in-app only; SMS / WhatsApp /
 *   email are Stage 2.
 * - User reads (`UserNotificationDb`): the signed-in user's own rows (RLS +
 *   explicit user_id filter, so an admin only sees their own too).
 * - Parameterized SQL only; payloads are PHI-free (ids + deep link).
 */
import {
  assertNotPrivileged,
  classifyPgError,
  classifyPgPermissionError,
  setRlsContext,
  withTransaction,
  type Pool,
  type PoolClient,
} from '@postopcare/common';
import type { Channel, EventType } from '../events';
import type {
  DbTransactor,
  DispatcherDbPort,
  NotificationRecord,
  TargetUser,
  UserNotificationDb,
  UserNotificationRepository,
} from '../ports';
const SYSTEM_USER_ID = '00000000-0000-0000-0000-000000000001';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function privilegeGuard(pool: Pool): () => Promise<void> {
  let check: Promise<void> | null = null;
  return async () => {
    check ??= assertNotPrivileged(pool).catch((err: unknown) => {
      check = null;
      throw err;
    });
    await check;
  };
}
async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw classifyPgError(err) ?? classifyPgPermissionError(err) ?? err;
  }
}
type TargetGroup = 'doctors' | 'patients' | 'all';
/** Who an event is for. Doctor-facing and patient-facing events are split. */
function groupFor(eventType: EventType): TargetGroup {
  switch (eventType) {
    case 'FOLLOWUP_SUBMITTED':
    case 'ATTACHMENT_QUARANTINED':
      return 'doctors';
    case 'DOCTOR_RESPONDED':
    case 'MILESTONE_OVERDUE':
      return 'patients';
    default:
      return 'all';
  }
}
const LOCAL_CHANNELS: Channel[] = ['inapp'];
class PgDispatcherRepository implements DispatcherDbPort {
  constructor(private readonly client: PoolClient) {}
  async setSessionContext(ctx: { userId: string; role: 'admin'; patientId: null }): Promise<void> {
    await setRlsContext(this.client, {
      userId: ctx.userId === 'system' ? SYSTEM_USER_ID : ctx.userId,
      role: ctx.role,
      patientId: null,
    });
  }
  async resolveTargets(eventType: EventType, patientId: string): Promise<TargetUser[]> {
    if (!UUID_RE.test(patientId)) return [];
    const group = groupFor(eventType);
    const { rows } = await this.client.query<{ user_id: string; role: string }>(
      'SELECT user_id, role FROM care_team_user_ids($1)',
      [patientId]
    );
    return rows
      .filter((r) => {
        const isDoctor = r.role === 'doctor';
        return group === 'all' || (group === 'doctors' ? isDoctor : !isDoctor);
      })
      .map((r) => ({ userId: r.user_id, enabledChannels: [...LOCAL_CHANNELS] }));
  }
  async insertNotification(input: {
    id: string;
    userId: string;
    eventType: EventType;
    payload: Record<string, unknown>;
  }): Promise<void> {
    await guarded(() =>
      this.client.query(
        `INSERT INTO notifications (id, user_id, event_type, payload)
         VALUES ($1,$2,$3,$4::jsonb)`,
        [input.id, input.userId, input.eventType, JSON.stringify(input.payload)]
      )
    );
  }
}
export function makePgNotificationDbTransactor(pool: Pool): DbTransactor {
  const ensureNotPrivileged = privilegeGuard(pool);
  return {
    async transaction<T>(fn: (repo: DispatcherDbPort) => Promise<T>) {
      await ensureNotPrivileged();
      return withTransaction(pool, (client) => fn(new PgDispatcherRepository(client)));
    },
  };
}
interface NotificationRow {
  id: string;
  event_type: string;
  payload: Record<string, unknown>;
  read_at: Date | null;
  created_at: Date;
}
const COLUMNS = 'id, event_type, payload, read_at, created_at';
function toRecord(r: NotificationRow): NotificationRecord {
  return {
    id: r.id,
    eventType: r.event_type,
    payload: r.payload,
    readAt: r.read_at ? r.read_at.toISOString() : null,
    createdAt: r.created_at.toISOString(),
  };
}
class PgUserNotificationRepository implements UserNotificationRepository {
  constructor(private readonly client: PoolClient) {}
  async setSessionContext(ctx: {
    userId: string;
    role: 'patient' | 'caregiver' | 'doctor' | 'admin';
    patientId: string | null;
  }): Promise<void> {
    await setRlsContext(this.client, ctx);
  }
  async listForUser(userId: string, limit: number): Promise<NotificationRecord[]> {
    if (!UUID_RE.test(userId)) return [];
    const { rows } = await this.client.query<NotificationRow>(
      `SELECT ${COLUMNS} FROM notifications
        WHERE user_id = $1 ORDER BY created_at DESC, id LIMIT $2`,
      [userId, limit]
    );
    return rows.map(toRecord);
  }
  async markRead(
    userId: string,
    notificationId: string,
    at: string
  ): Promise<NotificationRecord | null> {
    if (!UUID_RE.test(userId) || !UUID_RE.test(notificationId)) return null;
    const { rows } = await guarded(() =>
      this.client.query<NotificationRow>(
        `UPDATE notifications SET read_at = COALESCE(read_at, $3)
          WHERE id = $2 AND user_id = $1
          RETURNING ${COLUMNS}`,
        [userId, notificationId, at]
      )
    );
    return rows[0] ? toRecord(rows[0]) : null;
  }
}
export function makePgUserNotificationDb(pool: Pool): UserNotificationDb {
  const ensureNotPrivileged = privilegeGuard(pool);
  return {
    async transaction<T>(fn: (repo: UserNotificationRepository) => Promise<T>) {
      await ensureNotPrivileged();
      return withTransaction(pool, (client) => fn(new PgUserNotificationRepository(client)));
    },
  };
}
