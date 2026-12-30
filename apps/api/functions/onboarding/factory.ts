/**
 * Build the onboarding domain's dependency bundle from the Lambda environment.
 * Real adapters when DATABASE_URL / REDIS_URL are provided (local dev and
 * integration); otherwise fail-fast not-wired stubs. Unit tests inject fakes.
 */
import { createPool } from '@postopcare/common';
import type { OnboardingConfig, OnboardingDeps } from './deps';
import type { DbPort } from './ports/db';
import type { CounterPort } from './ports/limiter';
import { consoleLogger } from './logger';
import { makePgOnboardingDbPort } from './adapters/pg';
import { createRedisClient, makeIoRedisPort } from '../auth/adapters/redis';

function notWired(name: string): never {
  throw new Error(`onboarding ${name} adapter is not wired yet`);
}

const NOT_WIRED_DB: DbPort = {
  transaction: async () => notWired('DB'),
};

const NOT_WIRED_COUNTER: CounterPort = {
  incrWithExpire: async () => notWired('Redis'),
};

export const DEFAULT_CONFIG: OnboardingConfig = {
  reapplyMaxPerWindow: 5,
  reapplyWindowSeconds: 86_400,
};

export function buildDeps(env: NodeJS.ProcessEnv = process.env): OnboardingDeps {
  const pool = env.DATABASE_URL ? createPool({ connectionString: env.DATABASE_URL }) : null;
  return {
    db: pool ? makePgOnboardingDbPort(pool) : NOT_WIRED_DB,
    counter: env.REDIS_URL ? makeIoRedisPort(createRedisClient(env.REDIS_URL)) : NOT_WIRED_COUNTER,
    logger: consoleLogger,
    config: { ...DEFAULT_CONFIG },
  };
}
