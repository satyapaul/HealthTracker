/**
 * API-layer account-status gate for the dose/review domain: a pending doctor or
 * patient gets 403 FORBIDDEN with details.accountStatus.
 */
import { describe, expect, it } from 'vitest';
import { AccountStatusError } from '@postopcare/common';
import { route } from '../router';
import type { Principal } from '../http';
import { makeBundle } from './fakes';

describe('dose account gate', () => {
  const principals: Principal[] = [
    { userId: 'd1', role: 'doctor', patientId: '' },
    { userId: 'u-p1', role: 'patient', patientId: 'p1' },
  ];
  it.each(principals)('inactive $role gets FORBIDDEN with accountStatus', async (principal) => {
    const b = makeBundle();
    b.db.setSessionContext = async () => {
      throw new AccountStatusError('pending_review');
    };
    const res = await route(b.deps, {
      method: 'GET',
      path: '/followup/rows/row-1/dose-changes',
      headers: {},
      body: null,
      principal,
      pathParams: {},
    });
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body).error.details).toEqual({ accountStatus: 'pending_review' });
  });
});
