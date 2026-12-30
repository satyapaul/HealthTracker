/**
 * Onboarding domain unit tests (fakes only — no real DB / Redis).
 */
import { describe, expect, it } from 'vitest';
import { route } from '../router';
import type { OnboardingRequest, Principal } from '../http';
import { makeBundle, type FakeBundle } from './fakes';

const H1 = '11111111-1111-4111-8111-111111111111';
const D1 = '22222222-2222-4222-8222-222222222222';

function req(
  partial: Partial<OnboardingRequest> & Pick<OnboardingRequest, 'method' | 'path'>
): OnboardingRequest {
  return { headers: {}, body: null, principal: null, pathParams: {}, query: {}, ...partial };
}

function parse(body: string): {
  success: boolean;
  data: Record<string, unknown> | null;
  error: { code: string; details?: Record<string, unknown> } | null;
} {
  return JSON.parse(body);
}

const patientP = (id: string): Principal => ({
  userId: id,
  role: 'patient',
  patientId: `pt-${id}`,
});
const caregiverP = (id: string): Principal => ({
  userId: id,
  role: 'caregiver',
  patientId: `pt-${id}`,
});
const doctorP = (id: string): Principal => ({ userId: id, role: 'doctor', patientId: '' });

function seed(b: FakeBundle): void {
  b.db.hospitals = [{ id: H1, hospitalName: 'City Hospital' }];
  b.db.doctors = [
    { id: D1, displayName: 'Dr Asha Rao', hospitalId: H1, hospitalName: 'City Hospital' },
    {
      id: 'd-off',
      displayName: 'Dr Asha Inactive',
      hospitalId: H1,
      hospitalName: 'X',
      active: false,
    },
  ];
  b.db.users.set('p-active', {
    id: 'p-active',
    role: 'patient',
    status: 'active',
    patientId: 'pt-p-active',
  });
  b.db.users.set('p-pending', {
    id: 'p-pending',
    role: 'patient',
    status: 'pending_review',
    patientId: 'pt-p-pending',
  });
  b.db.users.set('p-rejected', {
    id: 'p-rejected',
    role: 'patient',
    status: 'rejected',
    rejectionReason: 'Photo of hospital card unreadable',
    patientId: 'pt-p-rejected',
  });
  b.db.users.set('c-active', {
    id: 'c-active',
    role: 'caregiver',
    status: 'active',
    patientId: 'pt-c-active',
  });
  b.db.users.set('d-pending', { id: 'd-pending', role: 'doctor', status: 'pending_review' });
  b.db.users.set('d-rejected', {
    id: 'd-rejected',
    role: 'doctor',
    status: 'rejected',
    rejectionReason: 'Incomplete',
  });
}

describe('authentication', () => {
  it('rejects a missing principal with 401', async () => {
    const b = makeBundle();
    const res = await route(b.deps, req({ method: 'GET', path: '/onboarding/status' }));
    expect(res.statusCode).toBe(401);
  });

  it('unknown route is NOT_FOUND', async () => {
    const b = makeBundle();
    const res = await route(
      b.deps,
      req({ method: 'GET', path: '/onboarding/nope', principal: patientP('p-active') })
    );
    expect(res.statusCode).toBe(404);
  });
});

describe('GET /onboarding/status', () => {
  it('returns status and the rejection reason to a rejected user', async () => {
    const b = makeBundle();
    seed(b);
    const res = await route(
      b.deps,
      req({ method: 'GET', path: '/onboarding/status', principal: patientP('p-rejected') })
    );
    expect(res.statusCode).toBe(200);
    expect(parse(res.body).data).toEqual({
      status: 'rejected',
      role: 'patient',
      rejectionReason: 'Photo of hospital card unreadable',
    });
  });

  it('returns pending without a reason', async () => {
    const b = makeBundle();
    seed(b);
    const res = await route(
      b.deps,
      req({ method: 'GET', path: '/onboarding/status', principal: patientP('p-pending') })
    );
    expect(parse(res.body).data).toMatchObject({ status: 'pending_review', rejectionReason: null });
  });

  it('never logs the rejection reason', async () => {
    const b = makeBundle();
    seed(b);
    await route(
      b.deps,
      req({ method: 'GET', path: '/onboarding/status', principal: patientP('p-rejected') })
    );
    expect(JSON.stringify(b.logger.lines)).not.toContain('unreadable');
  });
});

describe('GET /onboarding/hospitals', () => {
  it('lists id and name for a pending doctor', async () => {
    const b = makeBundle();
    seed(b);
    const res = await route(
      b.deps,
      req({ method: 'GET', path: '/onboarding/hospitals', principal: doctorP('d-pending') })
    );
    expect(parse(res.body).data).toEqual({
      hospitals: [{ id: H1, hospitalName: 'City Hospital' }],
    });
  });
});

describe('PUT /onboarding/doctor-profile', () => {
  const put = (b: FakeBundle, principal: Principal, body: unknown) =>
    route(
      b.deps,
      req({
        method: 'PUT',
        path: '/onboarding/doctor-profile',
        principal,
        body: JSON.stringify(body),
      })
    );

  it('a pending doctor submits a profile', async () => {
    const b = makeBundle();
    seed(b);
    const res = await put(b, doctorP('d-pending'), {
      displayName: '  Dr Meera Nair ',
      hospitalId: H1,
      roleAtHospital: 'Surgeon',
    });
    expect(res.statusCode).toBe(200);
    expect(b.db.profiles[0]).toMatchObject({ displayName: 'Dr Meera Nair', hospitalId: H1 });
  });

  it('a patient is forbidden', async () => {
    const b = makeBundle();
    seed(b);
    const res = await put(b, patientP('p-pending'), { displayName: 'Dr X Y', hospitalId: H1 });
    expect(res.statusCode).toBe(403);
    expect(b.db.profiles).toHaveLength(0);
  });

  it.each([
    [{ displayName: 'A', hospitalId: H1 }, 'displayName'],
    [{ displayName: 'Dr Valid', hospitalId: 'not-a-uuid' }, 'hospitalId'],
    [
      { displayName: 'Dr Valid', hospitalId: H1, roleAtHospital: 'x'.repeat(121) },
      'roleAtHospital',
    ],
  ])('validates input %#', async (body, field) => {
    const b = makeBundle();
    seed(b);
    const res = await put(b, doctorP('d-pending'), body);
    expect(res.statusCode).toBe(400);
    expect(parse(res.body).error?.details?.field).toBe(field);
  });

  it('an unavailable hospital is a VALIDATION_ERROR on hospitalId', async () => {
    const b = makeBundle();
    seed(b);
    const res = await put(b, doctorP('d-pending'), {
      displayName: 'Dr Valid',
      hospitalId: '33333333-3333-4333-8333-333333333333',
    });
    expect(res.statusCode).toBe(400);
    expect(parse(res.body).error?.details?.field).toBe('hospitalId');
  });

  it('an active doctor is forbidden by the database rule', async () => {
    const b = makeBundle();
    seed(b);
    b.db.users.set('d-active', { id: 'd-active', role: 'doctor', status: 'active' });
    const res = await put(b, doctorP('d-active'), { displayName: 'Dr Valid', hospitalId: H1 });
    expect(res.statusCode).toBe(403);
  });
});

describe('POST /onboarding/reapply', () => {
  const post = (b: FakeBundle, principal: Principal) =>
    route(b.deps, req({ method: 'POST', path: '/onboarding/reapply', principal }));

  it('a rejected user returns to pending_review', async () => {
    const b = makeBundle();
    seed(b);
    const res = await post(b, patientP('p-rejected'));
    expect(res.statusCode).toBe(200);
    expect(parse(res.body).data).toEqual({ status: 'pending_review' });
    expect(b.db.users.get('p-rejected')?.status).toBe('pending_review');
  });

  it('a pending user is forbidden', async () => {
    const b = makeBundle();
    seed(b);
    expect((await post(b, patientP('p-pending'))).statusCode).toBe(403);
  });

  it('a caregiver is forbidden before touching the counter', async () => {
    const b = makeBundle();
    seed(b);
    expect((await post(b, caregiverP('c-active'))).statusCode).toBe(403);
    expect(b.counter.store.size).toBe(0);
  });

  it('caps re-applications at 5 per window with RATE_LIMITED (429)', async () => {
    const b = makeBundle();
    seed(b);
    for (let i = 0; i < 5; i += 1) {
      b.db.users.get('d-rejected')!.status = 'rejected';
      expect((await post(b, doctorP('d-rejected'))).statusCode).toBe(200);
    }
    b.db.users.get('d-rejected')!.status = 'rejected';
    const res = await post(b, doctorP('d-rejected'));
    expect(res.statusCode).toBe(429);
    expect(parse(res.body).error?.code).toBe('RATE_LIMITED');
    expect(b.db.users.get('d-rejected')?.status).toBe('rejected');
  });
});

describe('GET /onboarding/doctors', () => {
  const search = (b: FakeBundle, principal: Principal, q?: string) =>
    route(
      b.deps,
      req({ method: 'GET', path: '/onboarding/doctors', principal, query: q ? { q } : {} })
    );

  it('an active patient gets only name and hospital fields', async () => {
    const b = makeBundle();
    seed(b);
    const res = await search(b, patientP('p-active'), ' asha ');
    expect(res.statusCode).toBe(200);
    expect(parse(res.body).data).toEqual({
      doctors: [
        { doctorId: D1, displayName: 'Dr Asha Rao', hospitalId: H1, hospitalName: 'City Hospital' },
      ],
    });
    expect(b.db.lastSearch).toBe('asha');
  });

  it.each(['p-pending', 'p-rejected'])('%s gets FORBIDDEN with accountStatus', async (id) => {
    const b = makeBundle();
    seed(b);
    const res = await search(b, patientP(id), 'asha');
    expect(res.statusCode).toBe(403);
    expect(parse(res.body).error?.details).toEqual({
      accountStatus: id === 'p-pending' ? 'pending_review' : 'rejected',
    });
    expect(b.db.lastSearch).toBeNull();
  });

  it('a caregiver and a doctor are forbidden', async () => {
    const b = makeBundle();
    seed(b);
    expect((await search(b, caregiverP('c-active'), 'asha')).statusCode).toBe(403);
    expect((await search(b, doctorP('d-pending'), 'asha')).statusCode).toBe(403);
  });

  it.each([undefined, '', ' a ', 'x'.repeat(61)])('rejects query %j', async (q) => {
    const b = makeBundle();
    seed(b);
    const res = await search(b, patientP('p-active'), q);
    expect(res.statusCode).toBe(400);
  });

  it('does not log the search text or doctor names', async () => {
    const b = makeBundle();
    seed(b);
    await search(b, patientP('p-active'), 'asha');
    const logged = JSON.stringify(b.logger.lines);
    expect(logged).not.toContain('asha');
    expect(logged).not.toContain('Rao');
  });
});

describe('POST /onboarding/connect-doctor', () => {
  const connect = (b: FakeBundle, principal: Principal, body: unknown) =>
    route(
      b.deps,
      req({
        method: 'POST',
        path: '/onboarding/connect-doctor',
        principal,
        body: JSON.stringify(body),
      })
    );

  it('sets the primary doctor, and a second connect is CONFLICT (409)', async () => {
    const b = makeBundle();
    seed(b);
    const first = await connect(b, patientP('p-active'), { doctorId: D1 });
    expect(first.statusCode).toBe(200);
    expect(b.db.primaryDoctor.get('pt-p-active')).toBe(D1);
    const second = await connect(b, patientP('p-active'), { doctorId: D1 });
    expect(second.statusCode).toBe(409);
    expect(parse(second.body).error?.code).toBe('CONFLICT');
  });

  it('an unknown or inactive doctor is NOT_FOUND', async () => {
    const b = makeBundle();
    seed(b);
    const res = await connect(b, patientP('p-active'), {
      doctorId: '44444444-4444-4444-8444-444444444444',
    });
    expect(res.statusCode).toBe(404);
  });

  it('a pending patient gets FORBIDDEN with accountStatus and nothing is linked', async () => {
    const b = makeBundle();
    seed(b);
    const res = await connect(b, patientP('p-pending'), { doctorId: D1 });
    expect(res.statusCode).toBe(403);
    expect(parse(res.body).error?.details).toEqual({ accountStatus: 'pending_review' });
    expect(b.db.primaryDoctor.size).toBe(0);
  });

  it('a caregiver is forbidden', async () => {
    const b = makeBundle();
    seed(b);
    const res = await connect(b, caregiverP('c-active'), { doctorId: D1 });
    expect(res.statusCode).toBe(403);
    expect(b.db.primaryDoctor.size).toBe(0);
  });

  it('rejects a non-uuid doctorId', async () => {
    const b = makeBundle();
    seed(b);
    const res = await connect(b, patientP('p-active'), { doctorId: 'abc' });
    expect(res.statusCode).toBe(400);
  });
});
