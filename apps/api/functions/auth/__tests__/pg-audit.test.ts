/**
 * The pg audit writer issues one parameterized INSERT (no interpolation).
 */
import { describe, it, expect } from 'vitest';
import type { Pool } from '@postopcare/common';
import { makePgAuditWriter } from '../adapters/pg-audit';
describe('makePgAuditWriter', () => {
  it('inserts with bound parameters only', async () => {
    const calls: { sql: string; params: unknown[] }[] = [];
    const pool = {
      query: async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        if (sql.includes('pg_roles')) return { rows: [{ rolsuper: false, rolbypassrls: false }] };
        return { rows: [] };
      },
    } as unknown as Pool;
    await makePgAuditWriter(pool).write({
      eventType: 'AUTH_OTP_SENT',
      subjectRef: 'abc',
      occurredAt: '2026-01-01T00:00:00.000Z',
      detail: { provider: 'sms' },
    });
    const insert = calls.find((c) => c.sql.includes('audit_auth_events'));
    expect(insert?.params).toEqual([
      'AUTH_OTP_SENT',
      null,
      'abc',
      '2026-01-01T00:00:00.000Z',
      '{"provider":"sms"}',
    ]);
    expect(insert?.sql).not.toContain('abc');
  });
});
