/**
 * API-layer account-status gate for the milestone domain.
 */
import { describe, expect, it } from 'vitest';
import { AccountStatusError } from '@postopcare/common';
import { route } from '../router';
import { makeMilestoneBundle } from './fakes';

describe('milestone account gate', () => {
  it('an inactive account gets FORBIDDEN with accountStatus', async () => {
    const b = makeMilestoneBundle();
    b.db.setSessionContext = async () => {
      throw new AccountStatusError('rejected');
    };
    const res = await route(b.deps, {
      method: 'GET',
      path: '/milestones',
      headers: {},
      body: null,
      principal: { userId: 'u-p1', role: 'patient', patientId: 'p1' },
      pathParams: {},
      query: {},
    });
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body).error.details).toEqual({ accountStatus: 'rejected' });
  });
});
