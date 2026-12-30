import { describe, expect, it } from 'vitest';
import type { PoolClient } from 'pg';
import { AccountStatusError, assertAccountActive, getAccountStatus } from './pg';

function fakeClient(status: string | null | undefined): PoolClient {
  return {
    query: async () => ({ rows: status === undefined ? [] : [{ s: status }] }),
  } as unknown as PoolClient;
}

describe('assertAccountActive', () => {
  it('passes for an active account', async () => {
    await expect(assertAccountActive(fakeClient('active'))).resolves.toBeUndefined();
  });

  it.each(['pending_review', 'rejected', 'disabled', 'pending_verification'])(
    'throws AccountStatusError carrying %s',
    async (status) => {
      const err = await assertAccountActive(fakeClient(status)).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AccountStatusError);
      expect((err as AccountStatusError).accountStatus).toBe(status);
    }
  );

  it('fails closed when there is no user row', async () => {
    const err = await assertAccountActive(fakeClient(null)).catch((e: unknown) => e);
    expect((err as AccountStatusError).accountStatus).toBe('unknown');
    await expect(assertAccountActive(fakeClient(undefined))).rejects.toBeInstanceOf(
      AccountStatusError
    );
  });
});

describe('getAccountStatus', () => {
  it('returns the status or null', async () => {
    expect(await getAccountStatus(fakeClient('rejected'))).toBe('rejected');
    expect(await getAccountStatus(fakeClient(null))).toBeNull();
  });
});
