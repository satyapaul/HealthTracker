/**
 * Admin onboarding endpoints (Stage 1). Injected fakes only — no real IO.
 */
import { describe, it, expect } from 'vitest';
import { DbConstraintError } from '@postopcare/common';
import { route } from '../router';
import type { AdminRequest, Principal } from '../http';
import { makeBundle } from './fakes';
function req(partial: Partial<AdminRequest> & Pick<AdminRequest, 'method' | 'path'>): AdminRequest {
  return { headers: {}, body: null, principal: null, pathParams: {}, query: {}, ...partial };
}
function parse(body: string) {
  return JSON.parse(body) as {
    success: boolean;
    data: Record<string, any> | null; // eslint-disable-line @typescript-eslint/no-explicit-any
    error: { code: string } | null;
  };
}
const admin: Principal = { userId: 'admin-1', role: 'admin', patientId: '' };
const doctor: Principal = { userId: 'doctor-1', role: 'doctor', patientId: '' };
const patient: Principal = { userId: 'p-1', role: 'patient', patientId: 'pat-1' };
describe('admin onboarding authorization', () => {
  const routes: [string, string, unknown][] = [
    ['GET', '/admin/doctors', undefined],
    ['POST', '/admin/doctors', { displayName: 'Dr X', phoneNumber: '+919999900010' }],
    ['POST', '/admin/patients/pat-1/user', { phoneNumber: '+919999900011' }],
    ['POST', '/admin/patients/pat-1/assignments', { doctorId: 'd-1' }],
  ];
  for (const [method, path, body] of routes) {
    it(`${method} ${path}: 403 for doctor and patient, 401 unauthenticated`, async () => {
      const { deps } = makeBundle();
      const b = body === undefined ? null : JSON.stringify(body);
      for (const principal of [doctor, patient]) {
        const res = await route(deps, req({ method, path, body: b, principal }));
        expect(res.statusCode).toBe(403);
        expect(parse(res.body).error?.code).toBe('FORBIDDEN');
      }
      const anon = await route(deps, req({ method, path, body: b }));
      expect(anon.statusCode).toBe(401);
    });
  }
});
describe('POST /admin/doctors', () => {
  it('creates a doctor and lists it', async () => {
    const { deps, db } = makeBundle();
    const res = await route(
      deps,
      req({
        method: 'POST',
        path: '/admin/doctors',
        principal: admin,
        body: JSON.stringify({ displayName: 'Dr Rao', phoneNumber: '+919999900010' }),
      })
    );
    expect(res.statusCode).toBe(201);
    const created = parse(res.body).data?.doctor;
    expect(created.role).toBe('doctor');
    expect(db.users.get(created.id)).toBe('doctor');
    const list = await route(
      deps,
      req({ method: 'GET', path: '/admin/doctors', principal: admin })
    );
    expect(parse(list.body).data?.doctors).toHaveLength(1);
  });
  it('rejects a phone that is not E.164 with 400', async () => {
    const { deps } = makeBundle();
    const res = await route(
      deps,
      req({
        method: 'POST',
        path: '/admin/doctors',
        principal: admin,
        body: JSON.stringify({ displayName: 'Dr Rao', phoneNumber: '9999900010' }),
      })
    );
    expect(res.statusCode).toBe(400);
  });
  it('maps a unique violation to 409', async () => {
    const { deps, db } = makeBundle();
    db.createDoctorUser = async () => {
      throw new DbConstraintError('unique', 'users_email_key');
    };
    const res = await route(
      deps,
      req({
        method: 'POST',
        path: '/admin/doctors',
        principal: admin,
        body: JSON.stringify({ displayName: 'Dr Rao', phoneNumber: '+919999900010' }),
      })
    );
    expect(res.statusCode).toBe(409);
  });
});
describe('patient login + assignment', () => {
  it('links a patient user named after the chart, then assigns a doctor', async () => {
    const { deps, db } = makeBundle();
    db.patientNames.set('pat-1', 'Chart Name');
    const link = await route(
      deps,
      req({
        method: 'POST',
        path: '/admin/patients/pat-1/user',
        principal: admin,
        body: JSON.stringify({ phoneNumber: '+919999900011' }),
      })
    );
    expect(link.statusCode).toBe(201);
    const user = parse(link.body).data?.user;
    expect(user.linkedPatientId).toBe('pat-1');
    expect(user.displayName).toBe('Chart Name');
    db.users.set('d-1', 'doctor');
    const assign = await route(
      deps,
      req({
        method: 'POST',
        path: '/admin/patients/pat-1/assignments',
        principal: admin,
        body: JSON.stringify({ doctorId: 'd-1' }),
      })
    );
    expect(assign.statusCode).toBe(201);
    expect(db.assignments).toEqual([{ doctorId: 'd-1', patientId: 'pat-1' }]);
  });
  it('404 for an unknown chart; 400 when the assignee is not a doctor', async () => {
    const { deps, db } = makeBundle();
    const missing = await route(
      deps,
      req({
        method: 'POST',
        path: '/admin/patients/nope/user',
        principal: admin,
        body: JSON.stringify({ phoneNumber: '+919999900011' }),
      })
    );
    expect(missing.statusCode).toBe(404);
    db.patientNames.set('pat-1', 'Chart Name');
    db.users.set('u-1', 'admin');
    const notDoctor = await route(
      deps,
      req({
        method: 'POST',
        path: '/admin/patients/pat-1/assignments',
        principal: admin,
        body: JSON.stringify({ doctorId: 'u-1' }),
      })
    );
    expect(notDoctor.statusCode).toBe(400);
  });
});
