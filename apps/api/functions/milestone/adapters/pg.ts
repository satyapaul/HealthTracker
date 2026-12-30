/**
 * PostgreSQL adapters for the milestone domain: the doctor-facing repository
 * (create/list) and the evaluator transactor (due reminders, overdue flags).
 *
 * - Parameterized SQL only; RLS context via `setRlsContext`.
 * - The pool MUST connect as `postopcare_app` (verified lazily).
 * - The evaluator runs under the trusted system admin context; the service
 *   passes the literal 'system', mapped here to the seeded system admin UUID.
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
  DbPort,
  DueReminder,
  EvaluatorDbPort,
  EvaluatorDbTransactor,
  MilestoneRecord,
  MilestoneRepository,
  NewMilestoneInput,
  NewReminderInput,
  SessionContext,
} from '../ports';
import type { ReminderType } from '../reminder-schedule';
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
async function applyContext(client: PoolClient, ctx: SessionContext): Promise<void> {
  await setRlsContext(client, {
    userId: ctx.userId === 'system' ? SYSTEM_USER_ID : ctx.userId,
    role: ctx.role,
    patientId: ctx.patientId ?? null,
  });
}
interface MilestoneRow {
  id: string;
  patient_id: string;
  type: MilestoneRecord['type'];
  title: string;
  description: string | null;
  due_date: string;
  status: MilestoneRecord['status'];
  source: MilestoneRecord['source'];
  linked_follow_up_row_id: string | null;
  created_at: Date;
}
/** DATE is read as text to avoid timezone shifts. */
const MILESTONE_COLUMNS = `id, patient_id, type, title, description,
  to_char(due_date, 'YYYY-MM-DD') AS due_date, status, source, linked_follow_up_row_id, created_at`;
function toMilestone(r: MilestoneRow): MilestoneRecord {
  return {
    id: r.id,
    patientId: r.patient_id,
    type: r.type,
    title: r.title,
    description: r.description,
    dueDate: r.due_date,
    status: r.status,
    source: r.source,
    linkedFollowUpRowId: r.linked_follow_up_row_id,
    createdAt: r.created_at.toISOString(),
  };
}
class PgMilestoneRepository implements MilestoneRepository {
  constructor(private readonly client: PoolClient) {}
  async setSessionContext(ctx: SessionContext): Promise<void> {
    await applyContext(this.client, ctx);
    // API-layer account gate (beside the V31 RLS gates); the system context used
    // by the evaluator goes through PgEvaluatorRepository instead.
    if (ctx.userId !== 'system') await assertAccountActive(this.client);
  }
  async isDoctorAssignedToPatient(doctorId: string, patientId: string): Promise<boolean> {
    if (!isUuid(doctorId) || !isUuid(patientId)) return false;
    const { rows } = await this.client.query(
      `SELECT 1 FROM doctor_patient_assignments WHERE doctor_id = $1 AND patient_id = $2`,
      [doctorId, patientId]
    );
    return rows.length > 0;
  }
  async createMilestone(input: NewMilestoneInput): Promise<MilestoneRecord> {
    const { rows } = await guarded(() =>
      this.client.query<MilestoneRow>(
        `INSERT INTO milestones (id, patient_id, type, title, description, due_date, source)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         RETURNING ${MILESTONE_COLUMNS}`,
        [
          input.id,
          input.patientId,
          input.type,
          input.title,
          input.description,
          input.dueDate,
          input.source,
        ]
      )
    );
    return toMilestone(rows[0]);
  }
  async addReminder(input: NewReminderInput): Promise<void> {
    await guarded(() =>
      this.client.query(
        `INSERT INTO reminder_schedules (id, milestone_id, reminder_type, offset_days, scheduled_at)
         VALUES ($1,$2,$3,$4,$5)`,
        [input.id, input.milestoneId, input.reminderType, input.offsetDays, input.scheduledAt]
      )
    );
  }
  async listMilestonesForPatient(patientId: string): Promise<MilestoneRecord[]> {
    if (!isUuid(patientId)) return [];
    const { rows } = await this.client.query<MilestoneRow>(
      `SELECT ${MILESTONE_COLUMNS} FROM milestones
        WHERE patient_id = $1 ORDER BY due_date, id`,
      [patientId]
    );
    return rows.map(toMilestone);
  }
}
interface DueRow {
  reminder_id: string;
  milestone_id: string;
  reminder_type: ReminderType;
  patient_id: string;
  sms_enabled: boolean;
  whatsapp_enabled: boolean;
  has_phone: boolean;
  has_whatsapp: boolean;
}
class PgEvaluatorRepository implements EvaluatorDbPort {
  constructor(private readonly client: PoolClient) {}
  setSessionContext(ctx: SessionContext): Promise<void> {
    return applyContext(this.client, ctx);
  }
  /**
   * FOR UPDATE OF r SKIP LOCKED: two overlapping evaluator passes never pick the
   * same reminder (no duplicate sends).
   */
  async findDueReminders(windowEndIso: string): Promise<DueReminder[]> {
    const { rows } = await this.client.query<DueRow>(
      `SELECT r.id AS reminder_id, r.milestone_id, r.reminder_type, m.patient_id,
              COALESCE((p.reminder_preferences->>'sms_enabled')::boolean, TRUE) AS sms_enabled,
              COALESCE((p.reminder_preferences->>'whatsapp_enabled')::boolean, TRUE) AS whatsapp_enabled,
              (p.phone_number IS NOT NULL AND btrim(p.phone_number) <> '') AS has_phone,
              (p.whatsapp_number IS NOT NULL AND btrim(p.whatsapp_number) <> '') AS has_whatsapp
         FROM reminder_schedules r
         JOIN milestones m ON m.id = r.milestone_id
         JOIN patients p ON p.id = m.patient_id
        WHERE r.status = 'pending' AND r.scheduled_at <= $1
          AND m.status = 'scheduled' AND p.reminder_opt_out = FALSE
        ORDER BY r.scheduled_at, r.id
          FOR UPDATE OF r SKIP LOCKED`,
      [windowEndIso]
    );
    return rows.map((r) => ({
      reminderId: r.reminder_id,
      milestoneId: r.milestone_id,
      reminderType: r.reminder_type,
      patientId: r.patient_id,
      smsEnabled: r.sms_enabled,
      whatsappEnabled: r.whatsapp_enabled,
      hasPhone: r.has_phone,
      hasWhatsapp: r.has_whatsapp,
    }));
  }
  async markReminderSent(reminderId: string, sentAtIso: string): Promise<void> {
    await this.client.query(
      `UPDATE reminder_schedules SET status = 'sent', sent_at = $2
        WHERE id = $1 AND status = 'pending'`,
      [reminderId, sentAtIso]
    );
  }
  async findOverdueMilestoneIds(todayIso: string): Promise<string[]> {
    const { rows } = await this.client.query<{ id: string }>(
      `SELECT id FROM milestones
        WHERE status = 'scheduled' AND due_date < $1::date ORDER BY due_date, id`,
      [todayIso]
    );
    return rows.map((r) => r.id);
  }
  async markMilestoneOverdue(milestoneId: string): Promise<void> {
    await this.client.query(
      `UPDATE milestones SET status = 'overdue' WHERE id = $1 AND status = 'scheduled'`,
      [milestoneId]
    );
  }
}
export function makePgMilestoneDbPort(pool: Pool): DbPort {
  const ensureNotPrivileged = privilegeGuard(pool);
  return {
    async transaction<T>(fn: (repo: MilestoneRepository) => Promise<T>) {
      await ensureNotPrivileged();
      return withTransaction(pool, (client) => fn(new PgMilestoneRepository(client)));
    },
  };
}
export function makePgEvaluatorDbTransactor(pool: Pool): EvaluatorDbTransactor {
  const ensureNotPrivileged = privilegeGuard(pool);
  return {
    async transaction<T>(fn: (repo: EvaluatorDbPort) => Promise<T>) {
      await ensureNotPrivileged();
      return withTransaction(pool, (client) => fn(new PgEvaluatorRepository(client)));
    },
  };
}
