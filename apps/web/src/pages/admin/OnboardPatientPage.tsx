import { useEffect, useState } from 'react';
import { Button, Card, TextField } from '../../ui';
import { adminApi } from '../../api/endpoints';
import { ApiError } from '../../api/client';
import type { DoctorAccount, HospitalRecord } from '../../api/types';
import { MIN_DATE, todayIso } from '../../lib/dates';

/**
 * Admin: onboard a patient. Creates the chart, links the patient's login by
 * phone number, and assigns the primary doctor.
 */
export function OnboardPatientPage() {
  const [hospitals, setHospitals] = useState<HospitalRecord[]>([]);
  const [doctors, setDoctors] = useState<DoctorAccount[]>([]);
  const [f, setF] = useState({
    name: '',
    ageYears: '',
    sex: 'M',
    maxId: '',
    dateOfOperation: '',
    diagnosis: '',
    histopathology: '',
    anastomosisType: '',
    contactEmail: '',
    phone: '',
    hospitalId: '',
    doctorId: '',
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    Promise.all([adminApi.listHospitals({ status: 'active' }), adminApi.listDoctors()])
      .then(([h, d]) => {
        if (!active) return;
        setHospitals(h.hospitals);
        setDoctors(d.doctors);
        setF((s) => ({
          ...s,
          hospitalId: h.hospitals[0]?.id ?? '',
          doctorId: d.doctors[0]?.id ?? '',
        }));
      })
      .catch((err) => {
        if (active)
          setError(err instanceof ApiError ? err.message : 'Could not load the form data.');
      });
    return () => {
      active = false;
    };
  }, []);

  const set = (k: keyof typeof f) => (e: { target: { value: string } }) =>
    setF((s) => ({ ...s, [k]: e.target.value }));

  async function submit() {
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      const chart = await adminApi.createPatient({
        name: f.name.trim(),
        ageYears: Number(f.ageYears),
        sex: f.sex,
        maxId: f.maxId.trim(),
        dateOfOperation: f.dateOfOperation,
        diagnosis: f.diagnosis.trim(),
        histopathology: f.histopathology.trim(),
        anastomosisType: f.anastomosisType.trim(),
        contactEmail: f.contactEmail.trim(),
        procedureHospitalId: f.hospitalId,
        primaryDoctorId: f.doctorId || undefined,
      });
      await adminApi.linkPatientUser(chart.id, f.phone.trim());
      if (f.doctorId) await adminApi.assignDoctor(chart.id, f.doctorId);
      setDone('Patient onboarded. They can now sign in with their phone number.');
      setF((s) => ({
        ...s,
        name: '',
        ageYears: '',
        maxId: '',
        diagnosis: '',
        histopathology: '',
        anastomosisType: '',
        contactEmail: '',
        phone: '',
      }));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not onboard the patient.');
    } finally {
      setBusy(false);
    }
  }

  const ready =
    f.name &&
    f.ageYears &&
    f.maxId &&
    f.dateOfOperation &&
    f.diagnosis &&
    f.histopathology &&
    f.anastomosisType &&
    f.contactEmail &&
    f.phone &&
    f.hospitalId;

  return (
    <div style={{ display: 'grid', gap: '16px' }}>
      <h1 style={{ fontSize: '26px', fontWeight: 700 }}>Onboard Patient</h1>
      <Card>
        <div style={{ display: 'grid', gap: '12px' }}>
          <TextField label="Full name" value={f.name} onChange={set('name')} />
          <TextField
            label="Age (years)"
            inputMode="numeric"
            value={f.ageYears}
            onChange={set('ageYears')}
          />
          <label style={{ display: 'grid', gap: '6px', fontWeight: 600 }}>
            Sex
            <select
              value={f.sex}
              onChange={set('sex')}
              style={{ padding: '12px', fontSize: '16px' }}
            >
              <option value="M">Male</option>
              <option value="F">Female</option>
              <option value="O">Other</option>
            </select>
          </label>
          <TextField label="Hospital record number" value={f.maxId} onChange={set('maxId')} />
          <TextField
            label="Date of operation"
            type="date"
            min={MIN_DATE}
            max={todayIso()}
            value={f.dateOfOperation}
            onChange={set('dateOfOperation')}
          />
          <TextField label="Diagnosis" value={f.diagnosis} onChange={set('diagnosis')} />
          <TextField
            label="Histopathology"
            value={f.histopathology}
            onChange={set('histopathology')}
          />
          <TextField
            label="Anastomosis type"
            value={f.anastomosisType}
            onChange={set('anastomosisType')}
          />
          <TextField
            label="Contact email"
            type="email"
            value={f.contactEmail}
            onChange={set('contactEmail')}
          />
          <TextField label="Patient phone (E.164)" value={f.phone} onChange={set('phone')} />
          <label style={{ display: 'grid', gap: '6px', fontWeight: 600 }}>
            Procedure hospital
            <select
              value={f.hospitalId}
              onChange={set('hospitalId')}
              style={{ padding: '12px', fontSize: '16px' }}
            >
              {hospitals.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.hospitalName}
                </option>
              ))}
            </select>
          </label>
          <label style={{ display: 'grid', gap: '6px', fontWeight: 600 }}>
            Primary doctor
            <select
              value={f.doctorId}
              onChange={set('doctorId')}
              style={{ padding: '12px', fontSize: '16px' }}
            >
              <option value="">None</option>
              {doctors.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.displayName}
                </option>
              ))}
            </select>
          </label>
          <Button disabled={busy || !ready} onClick={() => void submit()}>
            {busy ? 'Onboarding…' : 'Onboard patient'}
          </Button>
          {done && <p role="status">{done}</p>}
          {error && (
            <p role="alert" style={{ color: 'var(--color-danger)' }}>
              {error}
            </p>
          )}
        </div>
      </Card>
    </div>
  );
}
