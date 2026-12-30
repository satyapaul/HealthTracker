/**
 * GET /patients/{id}/care-team: primary + assigned doctors; scoped by RLS
 * semantics (a patient sees only their own chart's team). Injected fakes only.
 */
import { describe, it, expect } from 'vitest';
import { route } from '../router';
import type { PatientRequest, Principal } from '../http';
import { makeBundle } from './fakes';

function req(path: string): PatientRequest {
  return {
    method: 'GET',
    path,
    headers: {},
    body: null,
    principal: null,
    pathParams: {},
    query: {},
  };
}
function parse(body: string) {
  return JSON.parse(body) as {
    success: boolean;
    data: { doctors: { doctorId: string; isPrimary: boolean }[] } | null;
    error: { code: string } | null;
  };
}

const patientA: Principal = { userId: 'user-a', role: 'patient', patientId: 'pa' };
const patientB: Principal = { userId: 'user-b', role: 'patient', patientId: 'pb' };
const admin: Principal = { userId: 'admin-1', role: 'admin', patientId: '' };

async function seed() {
  const b = makeBundle();
  for (const [id, primary] of [
    ['pa', 'doc-primary'],
    ['pb', 'doc-other'],
  ] as const) {
    await b.db.setSessionContext({ userId: 'admin-1', role: 'admin', patientId: null });
    await b.db.createPatient({ id, name: id, maxId: `MAX-${id}`, primaryDoctorId: primary });
  }
  b.db.assign('doc-assigned', 'pa');
  return b;
}

describe('GET /patients/{id}/care-team', () => {
  it('returns the primary doctor first, then assigned doctors, to the patient', async () => {
    const { deps } = await seed();
    const res = await route(deps, { ...req('/patients/pa/care-team'), principal: patientA });
    const body = parse(res.body);
    expect(res.statusCode).toBe(200);
    expect(body.data?.doctors).toEqual([
      { doctorId: 'doc-primary', isPrimary: true },
      { doctorId: 'doc-assigned', isPrimary: false },
    ]);
  });

  it('returns the team to an admin', async () => {
    const { deps } = await seed();
    const res = await route(deps, { ...req('/patients/pb/care-team'), principal: admin });
    expect(parse(res.body).data?.doctors).toEqual([{ doctorId: 'doc-other', isPrimary: true }]);
  });

  it("denies another patient's care team (404, no existence leak)", async () => {
    const { deps } = await seed();
    const res = await route(deps, { ...req('/patients/pa/care-team'), principal: patientB });
    expect(res.statusCode).toBe(404);
    expect(parse(res.body).error?.code).toBe('NOT_FOUND');
  });
});
