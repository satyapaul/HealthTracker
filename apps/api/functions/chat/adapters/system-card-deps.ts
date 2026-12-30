/**
 * ChatDeps for the trusted system-card path (followup/dose posters). Backed by
 * the real chat pg adapter; there is no push transport or event queue locally.
 */
import { randomUUID } from 'node:crypto';
import type { Pool } from '@postopcare/common';
import type { ChatDeps } from '../deps';
import { consoleLogger } from '../logger';
import { makePgChatDbPort } from './pg';
export function makeSystemCardChatDeps(pool: Pool): ChatDeps {
  return {
    db: makePgChatDbPort(pool),
    connections: {
      async connectionFor() {
        return null;
      },
      async push() {
        return false;
      },
    },
    queue: {
      async chatMessageReceived() {
        /* no transport locally */
      },
    },
    ids: { uuid: () => randomUUID() },
    clock: { now: () => new Date() },
    logger: consoleLogger,
  };
}
