/**
 * Admin self-onboarding review endpoints. Injected fakes only — no real IO.
 */
import { describe, it, expect } from 'vitest';
import { route } from '../router';
import type { AdminRequest, Principal } from '../http';
import type { ReviewQueueItem } from '../ports/db';
import { makeBundle, type FakeBundle } from './fakes';

function req(partial: Partial<AdminRequest> & Pick<AdminRequest, 'method' | 'path'>): AdminRequest {
  return { headers: {}, body: null, principal: null, pathParams: {}, query: {}, ...partial };
}

function parse(body: string) {
  return JSON.parse(body) as {
    success: boolean;
    data: Record<string, any> | null; // eslint-disable-line @typescript-eslint/no-explicit-any
    error: { code: string; details?: Record<string, unknown> } | null;
  };
}

const admin: Principal = { userId: 'admin-1', role: 'admin', patientId: '' };
const doctor: Principal = { userId: 'doctor-1', role: 'doctor', patientId: '' };
const patient: Principal = { userId: 'p-1', role: 'patient', patientId: 'pat-1' };

const PENDING_PATIENT = '11111111-1111-4111-8111-111111111111';
const PENDING_DOCTOR = '22222222-2222-4222-8222-222222222222';
const NO_PROFILE_DOCTOR = '33333333-3333-4333-8333-333333333333';
const ACTIVE_USER = '44444444-4444-4444-8444-444444444444';

function item(
  overrides: Partial<ReviewQueueItem> & Pick<ReviewQueueItem, 'userId'>
): ReviewQueueItem {
  return {
    role: 'patient',
    status: 'pending_review',
    displayName: 'Name',
    phoneNumber: '+919999900020',
    createdAt: '2026-01-01T00:00:00.000Z',
    lastReason: 'signup',
    patient: null,
    doctor: null,
    possibleDuplicate: false,
    ...overrides,
  };
}

function seed(b: FakeBundle): void {
  b.db.queue.set(PENDING_PATIENT, item({ userId: PENDING_PATIENT }));
  b.db.queue.set(
    PENDING_DOCTOR,
    item({
      userId: PENDING_DOCTOR,
      role: 'doctor',
      doctor: { hospitalId: 'h-1', hospitalName: 'City', roleAtHospital: null },
    })
  );
  b.db.queue.set(NO_PROFILE_DOCTOR, item({ userId: NO_PROFILE_DOCTOR, role: 'doctor' }));
  b.db.queue.set(ACTIVE_USER, item({ userId: ACTIVE_USER, status: 'active' }));
}

const approve = (b: FakeBundle, userId: string, principal: Principal | null = admin) =>
  route(b.deps, req({ method: 'POST', path: `/admin/onboarding/${userId}/approve`, principal }));
const reject = (
  b: FakeBundle,
  userId: string,
  body: unknown,
  principal: Principal | null = admin
) =>
  route(
    b.deps,
    req({
      method: 'POST',
      path: `/admin/onboarding/${userId}/reject`,
      principal,
      body: body === undefined ? null : JSON.stringify(body),
    })
  );

describe('review endpoints authorization', () => {
  it('403 for doctor and patient, 401 unauthenticated', async () => {
    const b = makeBundle();
    seed(b);
    for (const principal of [doctor, patient]) {
      expect((await approve(b, PENDING_PATIENT, principal)).statusCode).toBe(403);
      expect((await reject(b, PENDING_PATIENT, { reason: 'x' }, principal)).statusCode).toBe(403);
      const q = await route(
        b.deps,
        req({ method: 'GET', path: '/admin/onboarding/queue', principal })
      );
      expect(q.statusCode).toBe(403);
    }
    expect((await approve(b, PENDING_PATIENT, null)).statusCode).toBe(401);
    expect(b.db.reviews).toHaveLength(0);
  });
});

describe('GET /admin/onboarding/queue', () => {
  const queue = (b: FakeBundle, status?: string) =>
    route(
      b.deps,
      req({
        method: 'GET',
        path: '/admin/onboarding/queue',
        principal: admin,
        query: status ? { status } : {},
      })
    );

  it('defaults to pending_review', async () => {
    const b = makeBundle();
    seed(b);
    const res = await queue(b);
    expect(res.statusCode).toBe(200);
    const ids = (parse(res.body).data?.items as { userId: string }[]).map((i) => i.userId);
    expect(ids.sort()).toEqual([NO_PROFILE_DOCTOR, PENDING_DOCTOR, PENDING_PATIENT].sort());
  });

  it('lists rejected users on request', async () => {
    const b = makeBundle();
    seed(b);
    await reject(b, PENDING_PATIENT, { reason: 'Unclear details' });
    const res = await queue(b, 'rejected');
    expect((parse(res.body).data?.items as unknown[]).length).toBe(1);
  });

  it('rejects an unknown status filter', async () => {
    const b = makeBundle();
    expect((await queue(b, 'active')).statusCode).toBe(400);
  });
});

describe('POST /admin/onboarding/{userId}/approve', () => {
  it('approves a pending patient', async () => {
    const b = makeBundle();
    seed(b);
    const res = await approve(b, PENDING_PATIENT);
    expect(res.statusCode).toBe(200);
    expect(parse(res.body).data).toEqual({ userId: PENDING_PATIENT, status: 'active' });
    expect(b.db.reviews).toEqual([{ userId: PENDING_PATIENT, decision: 'approve', reason: null }]);
  });

  it('approving a non-pending user is CONFLICT (409)', async () => {
    const b = makeBundle();
    seed(b);
    const res = await approve(b, ACTIVE_USER);
    expect(res.statusCode).toBe(409);
    expect(parse(res.body).error?.code).toBe('CONFLICT');
  });

  it('approving twice is CONFLICT the second time', async () => {
    const b = makeBundle();
    seed(b);
    await approve(b, PENDING_PATIENT);
    expect((await approve(b, PENDING_PATIENT)).statusCode).toBe(409);
  });

  it('a doctor without a submitted profile is CONFLICT', async () => {
    const b = makeBundle();
    seed(b);
    expect((await approve(b, NO_PROFILE_DOCTOR)).statusCode).toBe(409);
    expect((await approve(b, PENDING_DOCTOR)).statusCode).toBe(200);
  });

  it('an unknown user is NOT_FOUND and a malformed id is VALIDATION_ERROR', async () => {
    const b = makeBundle();
    expect((await approve(b, '55555555-5555-4555-8555-555555555555')).statusCode).toBe(404);
    expect((await approve(b, 'not-a-uuid')).statusCode).toBe(400);
  });
});

describe('POST /admin/onboarding/{userId}/reject', () => {
  it.each([undefined, {}, { reason: '' }, { reason: '   ' }, { reason: 7 }])(
    'requires a non-blank reason (%j)',
    async (body) => {
      const b = makeBundle();
      seed(b);
      const res = await reject(b, PENDING_PATIENT, body);
      expect(res.statusCode).toBe(400);
      expect(parse(res.body).error?.code).toBe('VALIDATION_ERROR');
      expect(b.db.reviews).toHaveLength(0);
    }
  );

  it('rejects a reason longer than 500 characters but accepts exactly 500', async () => {
    const b = makeBundle();
    seed(b);
    expect((await reject(b, PENDING_PATIENT, { reason: 'x'.repeat(501) })).statusCode).toBe(400);
    expect((await reject(b, PENDING_PATIENT, { reason: 'x'.repeat(500) })).statusCode).toBe(200);
  });

  it('stores the trimmed reason and moves the user to rejected', async () => {
    const b = makeBundle();
    seed(b);
    const res = await reject(b, PENDING_PATIENT, { reason: '  MAX ID not found  ' });
    expect(res.statusCode).toBe(200);
    expect(parse(res.body).data).toEqual({ userId: PENDING_PATIENT, status: 'rejected' });
    expect(b.db.reviews[0].reason).toBe('MAX ID not found');
  });

  it('rejecting a non-pending user is CONFLICT', async () => {
    const b = makeBundle();
    seed(b);
    expect((await reject(b, ACTIVE_USER, { reason: 'No' })).statusCode).toBe(409);
  });

  it('never logs the reason, name or phone', async () => {
    const logged: string[] = [];
    const b = makeBundle();
    seed(b);
    b.deps.logger = {
      info: (e, f) => logged.push(JSON.stringify({ e, f })),
      warn: (e, f) => logged.push(JSON.stringify({ e, f })),
      error: (e, f) => logged.push(JSON.stringify({ e, f })),
    };
    await reject(b, PENDING_PATIENT, { reason: 'secret reason text' });
    await approve(b, ACTIVE_USER);
    const all = logged.join('\n');
    expect(all).not.toContain('secret reason text');
    expect(all).not.toContain('+919999900020');
    expect(all).toContain('admin.onboarding.reviewed');
  });
});
