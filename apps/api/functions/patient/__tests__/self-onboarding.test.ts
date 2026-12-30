/**
 * Self-onboarding rules for the patient domain: a pending/rejected patient edits
 * their own header and MAX ID; approval locks those fields; primaryDoctorId stays
 * admin-only; inactive accounts are refused on the doctor/care-team paths.
 */
import { describe, it, expect } from 'vitest';
import { route } from '../router';
import type { PatientRequest, Principal } from '../http';
import { makeBundle, type FakeBundle } from './fakes';

function req(
  partial: Partial<PatientRequest> & Pick<PatientRequest, 'method' | 'path'>
): PatientRequest {
  return { headers: {}, body: null, principal: null, pathParams: {}, query: {}, ...partial };
}

function parse(body: string): {
  data: Record<string, unknown> | null;
  error: { code: string; details?: Record<string, unknown> } | null;
} {
  return JSON.parse(body);
}

const admin: Principal = { userId: 'admin-1', role: 'admin', patientId: '' };
const doctor: Principal = { userId: 'doctor-1', role: 'doctor', patientId: '' };
const ID = 'patient-uuid-1';
const patientP: Principal = { userId: 'user-1', role: 'patient', patientId: ID };
const caregiverP: Principal = { userId: 'user-cg', role: 'caregiver', patientId: ID };

const HEADER_EDIT = {
  name: 'Self Entered',
  ageYears: 7,
  sex: 'F',
  dateOfOperation: '2026-03-01',
  diagnosis: 'Biliary atresia',
  histopathology: 'Cirrhosis',
  anastomosisType: 'Roux-en-Y',
  procedureHospitalId: '22222222-2222-4222-8222-222222222222',
  maxId: 'SHMS.123456',
};

async function seedChart(b: FakeBundle): Promise<void> {
  const res = await route(
    b.deps,
    req({
      method: 'POST',
      path: '/patients',
      principal: admin,
      body: JSON.stringify({
        name: 'Placeholder',
        ageYears: 1,
        sex: 'M',
        maxId: 'PENDING-abc',
        dateOfOperation: '2026-01-01',
        diagnosis: 'x',
        histopathology: 'x',
        anastomosisType: 'x',
        contactEmail: 'a@example.com',
        procedureHospitalId: '11111111-1111-4111-8111-111111111111',
      }),
    })
  );
  expect(res.statusCode).toBe(201);
}

const patch = (b: FakeBundle, principal: Principal, body: Record<string, unknown>) =>
  route(
    b.deps,
    req({ method: 'PATCH', path: `/patients/${ID}`, principal, body: JSON.stringify(body) })
  );

describe('PATCH /patients/{id} while the account is pending or rejected', () => {
  it.each(['pending_review', 'rejected'])(
    'a %s patient edits the header fields and maxId',
    async (status) => {
      const b = makeBundle();
      await seedChart(b);
      b.db.accountStatus = status;
      const res = await patch(b, patientP, HEADER_EDIT);
      expect(res.statusCode).toBe(200);
      expect(parse(res.body).data).toMatchObject({
        name: 'Self Entered',
        maxId: 'SHMS.123456',
        diagnosis: 'Biliary atresia',
        procedureHospitalId: '22222222-2222-4222-8222-222222222222',
      });
    }
  );

  it('primaryDoctorId stays admin-only even while pending', async () => {
    const b = makeBundle();
    await seedChart(b);
    b.db.accountStatus = 'pending_review';
    const res = await patch(b, patientP, { primaryDoctorId: 'some-doctor' });
    expect(res.statusCode).toBe(403);
    expect(parse(res.body).error?.details).toEqual({ field: 'primaryDoctorId' });
  });

  it('a duplicate maxId is CONFLICT on maxId', async () => {
    const b = makeBundle();
    await seedChart(b);
    await route(
      b.deps,
      req({
        method: 'POST',
        path: '/patients',
        principal: admin,
        body: JSON.stringify({
          name: 'Other',
          ageYears: 2,
          sex: 'M',
          maxId: 'SHMS.TAKEN',
          dateOfOperation: '2026-01-01',
          diagnosis: 'x',
          histopathology: 'x',
          anastomosisType: 'x',
          contactEmail: 'b@example.com',
          procedureHospitalId: '11111111-1111-4111-8111-111111111111',
        }),
      })
    );
    b.db.accountStatus = 'pending_review';
    const res = await patch(b, patientP, { maxId: 'SHMS.TAKEN' });
    expect(res.statusCode).toBe(409);
    expect(parse(res.body).error?.details).toEqual({ field: 'maxId' });
  });

  it('a caregiver does not get the relaxation', async () => {
    const b = makeBundle();
    await seedChart(b);
    b.db.accountStatus = 'pending_review';
    const res = await patch(b, caregiverP, { name: 'Changed' });
    expect(res.statusCode).toBe(403);
  });
});

describe('PATCH /patients/{id} after approval', () => {
  it.each(Object.keys(HEADER_EDIT))('an active patient cannot change %s', async (field) => {
    const b = makeBundle();
    await seedChart(b);
    b.db.accountStatus = 'active';
    const res = await patch(b, patientP, {
      [field]: (HEADER_EDIT as Record<string, unknown>)[field],
    });
    expect(res.statusCode).toBe(403);
    expect(parse(res.body).error?.details).toEqual({ field });
  });

  it('an active patient can still change contact fields and admin can change the header', async () => {
    const b = makeBundle();
    await seedChart(b);
    expect((await patch(b, patientP, { phoneNumber: '+919000000001' })).statusCode).toBe(200);
    expect((await patch(b, admin, { name: 'Admin Fixed', maxId: 'SHMS.999' })).statusCode).toBe(
      200
    );
  });
});

describe('inactive accounts on the doctor and care-team paths', () => {
  it.each([
    ['GET', `/patients/${ID}/care-team`, patientP],
    ['GET', '/patients', doctor], // a doctor's GET /patients is the dashboard
  ])('%s %s is FORBIDDEN with accountStatus', async (method, path, principal) => {
    const b = makeBundle();
    await seedChart(b);
    b.db.accountStatus = 'pending_review';
    const res = await route(b.deps, req({ method, path, principal }));
    expect(res.statusCode).toBe(403);
    expect(parse(res.body).error?.details).toEqual({ accountStatus: 'pending_review' });
  });

  it('a pending patient can still read their own chart and list', async () => {
    const b = makeBundle();
    await seedChart(b);
    b.db.accountStatus = 'pending_review';
    expect(
      (await route(b.deps, req({ method: 'GET', path: `/patients/${ID}`, principal: patientP })))
        .statusCode
    ).toBe(200);
    expect(
      (await route(b.deps, req({ method: 'GET', path: '/patients', principal: patientP })))
        .statusCode
    ).toBe(200);
  });
});

describe('disabled or unverified patient accounts are refused on the chart endpoints', () => {
  it.each(['disabled', 'pending_verification'])(
    'a %s patient gets 403 on GET and PATCH',
    async (status) => {
      const b = makeBundle();
      await seedChart(b);
      b.db.accountStatus = status;
      const get = await route(
        b.deps,
        req({ method: 'GET', path: `/patients/${ID}`, principal: patientP })
      );
      expect(get.statusCode).toBe(403);
      expect(parse(get.body).error?.details).toEqual({ accountStatus: status });
      const res = await patch(b, patientP, { phoneNumber: '+910000000000' });
      expect(res.statusCode).toBe(403);
      expect(parse(res.body).error?.details).toEqual({ accountStatus: status });
    }
  );
});
