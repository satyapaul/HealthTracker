/**
 * API-layer account-status gate for chat: an inactive account cannot read or
 * send; the HTTP entry maps AccountStatusError to FORBIDDEN with accountStatus.
 */
import { describe, expect, it } from 'vitest';
import { AccountStatusError } from '@postopcare/common';
import { handlerWithDeps } from '../index';
import { makeBundle } from './fakes';

describe('chat account gate', () => {
  it.each([
    ['GET', '/chat/threads/p1', null],
    ['POST', '/chat/threads/thr-1/messages', JSON.stringify({ body: 'hello' })],
  ])('%s %s is FORBIDDEN for a pending account', async (method, path, body) => {
    const b = makeBundle();
    b.db.setSessionContext = async () => {
      throw new AccountStatusError('pending_review');
    };
    const res = await handlerWithDeps(b.deps)({
      httpMethod: method,
      path,
      body,
      requestContext: {
        authorizer: { lambda: { userId: 'u-p1', role: 'patient', patientId: 'p1' } },
      },
    });
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body).error.details).toEqual({ accountStatus: 'pending_review' });
  });
});
