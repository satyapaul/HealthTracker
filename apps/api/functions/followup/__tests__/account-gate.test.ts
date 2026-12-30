/**
 * API-layer account-status gate: an inactive account gets 403 FORBIDDEN with
 * details.accountStatus (the PG adapter throws AccountStatusError from
 * setSessionContext; the router maps it).
 */
import { describe, expect, it } from 'vitest';
import { AccountStatusError } from '@postopcare/common';
import { route } from '../router';
import { makeBundle } from './fakes';

describe('followup account gate', () => {
  it.each(['pending_review', 'rejected'])(
    '%s gets FORBIDDEN with accountStatus',
    async (status) => {
      const b = makeBundle();
      b.db.setSessionContext = async () => {
        throw new AccountStatusError(status);
      };
      const res = await route(b.deps, {
        method: 'GET',
        path: '/followup/rows',
        headers: {},
        body: null,
        principal: { userId: 'u-p1', role: 'patient', patientId: 'p1' },
        pathParams: {},
        query: {},
      });
      expect(res.statusCode).toBe(403);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('FORBIDDEN');
      expect(body.error.details).toEqual({ accountStatus: status });
    }
  );
});
