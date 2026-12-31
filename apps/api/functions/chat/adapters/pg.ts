/**
 * PostgreSQL adapter for the chat domain (node-postgres via `@postopcare/common`).
 *
 * - Parameterized SQL only; the RLS context is applied via `setRlsContext`.
 * - The pool MUST connect as the least-privilege `postopcare_app` role
 *   (verified once, lazily, with assertNotPrivileged).
 * - chat_messages / chat_attachments are append-only: this adapter only ever
 *   INSERTs (plus the SECURITY DEFINER chat_mark_read / chat_post_system_card).
 * - The trusted-system context uses the non-routable system admin user id
 *   (the service passes the literal 'system', which is not a UUID).
 */
import {
  assertAccountActive,
  assertNotPrivileged,
  classifyPgError,
  classifyPgPermissionError,
  setRlsContext,
  withTransaction,
  type Pool,
  type PoolClient,
} from '@postopcare/common';
import type {
  ChatRepository,
  DbPort,
  MessageRecord,
  NewAttachmentInput,
  NewMessageInput,
  NewSystemCardInput,
  SessionContext,
  ThreadRecord,
} from '../ports';
/** Seeded by V8: the well-known system admin account. */
const SYSTEM_USER_ID = '00000000-0000-0000-0000-000000000001';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}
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
interface ThreadRow {
  id: string;
  patient_id: string;
  thread_type: ThreadRecord['threadType'];
  created_at: Date;
}
const THREAD_COLUMNS = 'id, patient_id, thread_type, created_at';
function toThread(r: ThreadRow): ThreadRecord {
  return {
    id: r.id,
    patientId: r.patient_id,
    threadType: r.thread_type,
    createdAt: r.created_at.toISOString(),
  };
}
interface MessageRow {
  id: string;
  thread_id: string;
  sender_user_id: string | null;
  sender_role: MessageRecord['senderRole'];
  body: string | null;
  urgency_flag: MessageRecord['urgencyFlag'];
  linked_follow_up_row_id: string | null;
  is_released: boolean;
  created_at: Date;
}
const MESSAGE_COLUMNS = `id, thread_id, sender_user_id, sender_role, body, urgency_flag,
  linked_follow_up_row_id, is_released, created_at`;
function toMessage(r: MessageRow): MessageRecord {
  return {
    id: r.id,
    threadId: r.thread_id,
    senderUserId: r.sender_user_id,
    senderRole: r.sender_role,
    body: r.body,
    urgencyFlag: r.urgency_flag,
    linkedFollowUpRowId: r.linked_follow_up_row_id,
    isReleased: r.is_released,
    createdAt: r.created_at.toISOString(),
  };
}
class PgChatRepository implements ChatRepository {
  constructor(private readonly client: PoolClient) {}
  async setSessionContext(ctx: SessionContext): Promise<void> {
    await setRlsContext(this.client, {
      userId: ctx.userId === 'system' ? SYSTEM_USER_ID : ctx.userId,
      role: ctx.role,
      patientId: ctx.patientId ?? null,
    });
    // API-layer account gate (beside the V31 RLS gates). The trusted system
    // context posts system cards on behalf of the platform and is not a person.
    if (ctx.userId !== 'system') await assertAccountActive(this.client);
  }
  async findThreadById(threadId: string): Promise<ThreadRecord | null> {
    if (!isUuid(threadId)) return null;
    const { rows } = await this.client.query<ThreadRow>(
      `SELECT ${THREAD_COLUMNS} FROM chat_threads WHERE id = $1`,
      [threadId]
    );
    return rows[0] ? toThread(rows[0]) : null;
  }
  async listThreads(patientId: string): Promise<ThreadRecord[]> {
    if (!isUuid(patientId)) return [];
    const { rows } = await this.client.query<ThreadRow>(
      `SELECT ${THREAD_COLUMNS} FROM chat_threads
        WHERE patient_id = $1 ORDER BY created_at, id`,
      [patientId]
    );
    return rows.map(toThread);
  }
  async listMessages(threadId: string): Promise<MessageRecord[]> {
    if (!isUuid(threadId)) return [];
    const { rows } = await this.client.query<MessageRow>(
      `SELECT ${MESSAGE_COLUMNS} FROM chat_messages
        WHERE thread_id = $1 AND is_released = TRUE
        ORDER BY created_at, id`,
      [threadId]
    );
    return rows.map(toMessage);
  }
  async insertMessage(input: NewMessageInput): Promise<MessageRecord> {
    // No RETURNING: the patient/doctor SELECT policies hide unreleased rows,
    // and RETURNING would re-check SELECT visibility. Insert then build the
    // record from the generated columns we asked for explicitly.
    const { rows } = await guarded(() =>
      this.client.query<{ created_at: Date }>(
        `WITH ins AS (
           INSERT INTO chat_messages
             (id, thread_id, sender_user_id, sender_role, body, urgency_flag,
              linked_follow_up_row_id, is_released)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         )
         SELECT now() AS created_at`,
        [
          input.id,
          input.threadId,
          input.senderUserId,
          input.senderRole,
          input.body,
          input.urgencyFlag,
          input.linkedFollowUpRowId,
          input.isReleased,
        ]
      )
    );
    return {
      id: input.id,
      threadId: input.threadId,
      senderUserId: input.senderUserId,
      senderRole: input.senderRole,
      body: input.body,
      urgencyFlag: input.urgencyFlag,
      linkedFollowUpRowId: input.linkedFollowUpRowId,
      isReleased: input.isReleased,
      createdAt: rows[0].created_at.toISOString(),
    };
  }
  async insertAttachment(input: NewAttachmentInput): Promise<void> {
    await guarded(() =>
      this.client.query(
        `INSERT INTO chat_attachments (id, message_id, object_key, mime_type, scan_status)
         VALUES ($1,$2,$3,$4,'pending')`,
        [input.id, input.messageId, input.objectKey, input.mimeType]
      )
    );
  }
  /** Care-team user ids via the V29 definer function (users is self-read only). */
  async threadMemberUserIds(threadId: string, exceptUserId: string): Promise<string[]> {
    const all = await this.threadAllMemberUserIds(threadId);
    return all.filter((id) => id !== exceptUserId);
  }
  async threadAllMemberUserIds(threadId: string): Promise<string[]> {
    const thread = await this.findThreadById(threadId);
    if (!thread) return [];
    const { rows } = await this.client.query<{ user_id: string }>(
      'SELECT user_id FROM care_team_user_ids($1)',
      [thread.patientId]
    );
    return rows.map((r) => r.user_id);
  }
  async ensureCareTeamThread(patientId: string, newThreadId: string): Promise<string> {
    const { rows } = await guarded(() =>
      this.client.query<{ id: string }>(
        `WITH ins AS (
           INSERT INTO chat_threads (id, patient_id, thread_type)
           VALUES ($1, $2, 'patient_care_team')
           ON CONFLICT (patient_id, thread_type) DO NOTHING
           RETURNING id
         )
         SELECT id FROM ins
         UNION ALL
         SELECT id FROM chat_threads WHERE patient_id = $2 AND thread_type = 'patient_care_team'
         LIMIT 1`,
        [newThreadId, patientId]
      )
    );
    return rows[0].id;
  }
  async findPrimaryDoctorId(patientId: string): Promise<string | null> {
    if (!isUuid(patientId)) return null;
    const { rows } = await this.client.query<{ primary_doctor_id: string | null }>(
      'SELECT primary_doctor_id FROM patients WHERE id = $1',
      [patientId]
    );
    return rows[0]?.primary_doctor_id ?? null;
  }
  /** System cards go through the V24 SECURITY DEFINER function (admin session only). */
  async insertSystemCard(input: NewSystemCardInput): Promise<MessageRecord> {
    const { rows } = await guarded(() =>
      this.client.query<{ id: string }>('SELECT chat_post_system_card($1, $2, $3) AS id', [
        input.threadId,
        input.body,
        input.linkedFollowUpRowId,
      ])
    );
    const { rows: msg } = await this.client.query<MessageRow>(
      `SELECT ${MESSAGE_COLUMNS} FROM chat_messages WHERE id = $1`,
      [rows[0].id]
    );
    return toMessage(msg[0]);
  }
  async markRead(messageId: string, readerId: string): Promise<void> {
    if (!isUuid(messageId)) return;
    await guarded(() => this.client.query('SELECT chat_mark_read($1, $2)', [messageId, readerId]));
  }
}
export function makePgChatDbPort(pool: Pool): DbPort {
  const ensureNotPrivileged = privilegeGuard(pool);
  return {
    async transaction<T>(fn: (repo: ChatRepository) => Promise<T>) {
      await ensureNotPrivileged();
      return withTransaction(pool, (client) => fn(new PgChatRepository(client)));
    },
  };
}
