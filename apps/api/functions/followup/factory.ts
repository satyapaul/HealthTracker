/**
 * Build the followup domain's dependency bundle from the Lambda environment.
 *
 * The real DB adapter (RDS Proxy + node-postgres), the hospital lookup
 * (hospitals table, Phase 3), and the S3 + Redis upload-intent adapters are
 * wired in later infra steps; until then they are clearly-marked not-wired
 * stubs so the function builds and deploys. Unit tests never call this — they
 * inject fakes directly.
 */
import { randomUUID } from 'node:crypto';
import type { FollowupConfig, FollowupDeps } from './deps';
import type { AttachmentRepository, DbPort, FollowupRepository } from './ports/db';
import type { HospitalLookup } from './ports/hospital';
import { DbHospitalPort } from './ports/hospital';
import type { S3Port, UploadIntentCache } from './ports/storage';
import type { ReminderCanceller } from './ports/reminders';
import type { SystemCardPoster } from './ports/system-card';
import { createPool } from '@postopcare/common';
import { makePgFollowupDbPort, makePgHospitalLookup } from './adapters/pg';
import { makeFsS3 } from './adapters/fs-storage';
import { makeRedisUploadIntents } from './adapters/redis-upload-intents';
import { createRedisClient } from '../auth/adapters/redis';
import { makePgReminderCanceller } from './adapters/pg-reminders';
import { makePgFollowupSystemCardPoster } from './adapters/pg-system-card';
import { makePgAuditWriter } from '../auth/adapters/pg-audit';
import type { AuditWriter } from '../auth/ports/audit';
import { consoleLogger } from './logger';

function notWiredDb(): DbPort {
  const fail = (): never => {
    throw new Error('followup DB adapter is not wired yet');
  };
  return {
    async transaction<T>(
      fn: (repo: FollowupRepository & AttachmentRepository) => Promise<T>
    ): Promise<T> {
      const repo: FollowupRepository & AttachmentRepository = {
        setSessionContext: async () => fail(),
        createRow: async () => fail(),
        findRowById: async () => fail(),
        existsForDate: async () => fail(),
        updateRow: async () => fail(),
        submitRow: async () => fail(),
        listRowsForPatient: async () => fail(),
        insertAttachment: async () => fail(),
        listAttachments: async () => fail(),
      };
      return fn(repo);
    },
  };
}

/**
 * HospitalLookup backed by the DB (WP 3.1). The concrete queries live in a thin
 * adapter wired alongside the DB adapter in the infra step; until then this is
 * a not-wired stub. The engagement-authorization RULE (Virtual-or-affiliation)
 * is in DbHospitalPort and is fully unit-tested with a fake lookup.
 */
function notWiredHospitalLookup(): HospitalLookup {
  const fail = (): never => {
    throw new Error('hospital lookup adapter is not wired yet');
  };
  return {
    async getHospital() {
      return fail();
    },
    async getPrimaryDoctorId() {
      return fail();
    },
    async hasActiveAffiliation() {
      return fail();
    },
  };
}

function notWiredS3(): S3Port {
  return {
    async presignPut() {
      throw new Error('S3 adapter is not wired yet');
    },
    async presignGet() {
      throw new Error('S3 adapter is not wired yet');
    },
    async objectExists() {
      throw new Error('S3 adapter is not wired yet');
    },
  };
}

function notWiredUploadIntents(): UploadIntentCache {
  return {
    async put() {
      throw new Error('upload-intent cache is not wired yet');
    },
    async get() {
      throw new Error('upload-intent cache is not wired yet');
    },
    async del() {
      throw new Error('upload-intent cache is not wired yet');
    },
  };
}

/**
 * Reminder canceller: the real adapter (DB UPDATEs under the patient RLS
 * context) is wired in the infra step. Until then it safely no-ops so a submit
 * still succeeds — the cancellation is a side effect, not a gate.
 */
function noopReminderCanceller(): ReminderCanceller {
  return {
    async cancelPendingForFollowup() {
      return { milestoneId: null, cancelledCount: 0 };
    },
  };
}

/**
 * System-card poster: the real adapter (wired in infra) delegates to the chat
 * domain's postSystemCard. Until then it no-ops so a submit still succeeds.
 */
function noopSystemCardPoster(): SystemCardPoster {
  return {
    async postFollowUpSubmitted() {
      /* no-op until the chat adapter is wired */
    },
  };
}

/** Fail-closed audit sink: a view URL is never issued without an audit record. */
function notWiredAudit(): AuditWriter {
  return {
    async write() {
      throw new Error('audit writer is not wired yet');
    },
  };
}
const DEFAULT_CONFIG: FollowupConfig = {
  allowedMimeTypes: ['application/pdf', 'image/jpeg', 'image/png'],
  maxUploadBytes: 20 * 1024 * 1024, // 20MB (LLD §4.3)
  uploadIntentTtlSeconds: 1800,
  viewUrlTtlSeconds: 300,
};

export function buildDeps(env: NodeJS.ProcessEnv = process.env): FollowupDeps {
  // Real Postgres adapters when DATABASE_URL is provided (local dev /
  // integration). In a deployed Lambda it is not set yet (credentials must come
  // from Secrets Manager), so the fail-fast not-wired stubs are kept.
  const pool = env.DATABASE_URL ? createPool({ connectionString: env.DATABASE_URL }) : null;
  return {
    db: pool ? makePgFollowupDbPort(pool) : notWiredDb(),
    hospital: new DbHospitalPort(pool ? makePgHospitalLookup(pool) : notWiredHospitalLookup()),
    // Local filesystem storage when STORAGE_DIR is set (Stage 1); S3 is Stage 2.
    s3: env.STORAGE_DIR
      ? makeFsS3({
          storageDir: env.STORAGE_DIR,
          publicBaseUrl: env.PUBLIC_BASE_URL ?? `http://localhost:${env.PORT ?? '8080'}`,
        })
      : notWiredS3(),
    reminders: pool ? makePgReminderCanceller(pool) : noopReminderCanceller(),
    systemCards: pool ? makePgFollowupSystemCardPoster(pool) : noopSystemCardPoster(),
    uploadIntents: env.REDIS_URL
      ? makeRedisUploadIntents(createRedisClient(env.REDIS_URL))
      : notWiredUploadIntents(),
    clock: { now: () => new Date() },
    ids: { uuid: () => randomUUID() },
    logger: consoleLogger,
    audit: pool ? makePgAuditWriter(pool) : notWiredAudit(),
    config: { ...DEFAULT_CONFIG },
  };
}
