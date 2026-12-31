/**
 * Build the chat domain deps from the environment. DB (RDS Proxy), the API
 * Gateway Management push, the Redis connection lookup, and the SQS event queue
 * are not-wired stubs; real adapters are deferred to infra. Unit tests inject
 * fakes directly.
 */
import { randomUUID } from 'node:crypto';
import type { ChatDeps } from './deps';
import type { ChatRepository, DbPort, ConnectionPush, ChatEventQueue } from './ports';
import { createPool } from '@postopcare/common';
import { makePgChatDbPort } from './adapters/pg';
import { consoleLogger } from './logger';

function notWiredDb(): DbPort {
  const fail = (): never => {
    throw new Error('chat DB adapter is not wired yet');
  };
  return {
    async transaction<T>(fn: (repo: ChatRepository) => Promise<T>): Promise<T> {
      const repo: ChatRepository = {
        setSessionContext: async () => fail(),
        findThreadById: async () => fail(),
        listThreads: async () => fail(),
        listMessages: async () => fail(),
        insertMessage: async () => fail(),
        insertAttachment: async () => fail(),
        threadMemberUserIds: async () => fail(),
        findPrimaryDoctorId: async () => fail(),
        ensureCareTeamThread: async () => fail(),
        insertSystemCard: async () => fail(),
        threadAllMemberUserIds: async () => fail(),
        markRead: async () => fail(),
      };
      return fn(repo);
    },
  };
}

function notWiredConnections(): ConnectionPush {
  return {
    async connectionFor() {
      return null; // no connected members until the Redis adapter is wired
    },
    async push() {
      throw new Error('API Gateway Management push is not wired yet');
    },
  };
}

function notWiredQueue(): ChatEventQueue {
  return {
    async chatMessageReceived() {
      throw new Error('chat event queue is not wired yet');
    },
  };
}

/**
 * Local (DATABASE_URL) queue: the ChatMessageReceived fan-out has no real
 * transport until Stage 2; in-app delivery is driven by the durable rows.
 */
function localQueue(): ChatEventQueue {
  return {
    async chatMessageReceived() {
      /* no transport locally; recipients read their own RLS-scoped rows */
    },
  };
}
export function buildDeps(
  env: NodeJS.ProcessEnv = process.env,
  overrides: { connections?: ConnectionPush } = {}
): ChatDeps {
  const pool = env.DATABASE_URL ? createPool({ connectionString: env.DATABASE_URL }) : null;
  return {
    db: pool ? makePgChatDbPort(pool) : notWiredDb(),
    // The real-stack server injects its SSE hub here; Lambda keeps the stub.
    connections: overrides.connections ?? notWiredConnections(),
    queue: pool ? localQueue() : notWiredQueue(),
    ids: { uuid: () => randomUUID() },
    clock: { now: () => new Date() },
    logger: consoleLogger,
  };
}
