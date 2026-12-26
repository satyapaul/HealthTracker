import path from 'node:path';
import { defineConfig } from 'vitest/config';

/**
 * Integration tests — need a REAL PostgreSQL 16 (+ Redis) with the Flyway
 * migrations applied. Kept out of the default `npm test` (which must run with no
 * infrastructure). Run with:
 *
 *   npm run db:up && npm run db:migrate
 *   npm run test:integration
 *
 * The shared layer is aliased to its SOURCE so the tests never run against a
 * stale compiled dist/.
 */
export default defineConfig({
  resolve: {
    alias: {
      '@postopcare/common': path.resolve(__dirname, 'layers/common/nodejs/src/index.ts'),
    },
  },
  test: {
    environment: 'node',
    include: ['integration/**/*.integration.test.ts'],
    testTimeout: 20_000,
    hookTimeout: 30_000,
    // One shared database: run files serially so seeded data can't collide.
    fileParallelism: false,
  },
});
