import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button, Card, TextField } from '../../ui';
import { branding } from '../../config/branding';
import { authApi, onboardingApi, patientApi } from '../../api/endpoints';
import { ApiError } from '../../api/client';
import { clearSession } from '../../api/session';
import { useSession } from '../../auth/useSession';
import { ApplicationStatusCard } from '../../features/onboarding/ApplicationStatusCard';
import { useApplicationStatus } from '../../features/onboarding/useApplicationStatus';
import type { OnboardingHospital } from '../../api/types';
import { MIN_DATE, todayIso } from '../../lib/dates';
import { pinVirtualHospital } from '../../features/hospitals/virtual-hospital';

const PLACEHOLDER_MAX_ID = 'PENDING-';

/**
 * Patient application screen shown while the account is pending review or was
 * rejected: status/reason, editable profile, and Re-apply. Portal tabs stay
 * closed until an admin approves (the API and RLS enforce this too).
 */
export function ApplicationStatusPage() {
  const session = useSession();
  const navigate = useNavigate();
  const { status, error: statusError, refresh } = useApplicationStatus();
  const [hospitals, setHospitals] = useState<OnboardingHospital[]>([]);
  const [f, setF] = useState({
    name: '',
    ageYears: '',
    sex: 'M',
    maxId: '',
    dateOfOperation: '',
    diagnosis: '',
    histopathology: '',
    anastomosisType: '',
    procedureHospitalId: '',
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const patientId = session?.patientId;

  useEffect(() => {
    let active = true;
    onboardingApi
      .hospitals()
      .then((r) => active && setHospitals(pinVirtualHospital(r.hospitals)))
      .catch(() => undefined);
    if (patientId) {
      patientApi
        .getChart(patientId)
        .then((c) => {
          if (!active) return;
          setF({
            name: c.name ?? '',
            ageYears: c.ageYears ? String(c.ageYears) : '',
            sex: c.sex || 'M',
            maxId: c.maxId?.startsWith(PLACEHOLDER_MAX_ID) ? '' : (c.maxId ?? ''),
            dateOfOperation: c.dateOfOperation ?? '',
            diagnosis: c.diagnosis ?? '',
            histopathology: c.histopathology ?? '',
            anastomosisType: c.anastomosisType ?? '',
            procedureHospitalId: c.procedureHospitalId ?? '',
          });
        })
        .catch(() => undefined);
    }
    return () => {
      active = false;
    };
  }, [patientId]);

  const set = (k: keyof typeof f) => (e: { target: { value: string } }) =>
    setF((s) => ({ ...s, [k]: e.target.value }));

  async function save(): Promise<boolean> {
    if (!patientId) return false;
    setError(null);
    setNote(null);
    const age = Number(f.ageYears);
    try {
      await patientApi.updateApplication(patientId, {
        ...(f.name.trim() && { name: f.name.trim() }),
        ...(f.ageYears && Number.isFinite(age) && { ageYears: age }),
        ...(f.sex && { sex: f.sex }),
        ...(f.maxId.trim() && { maxId: f.maxId.trim() }),
        ...(f.dateOfOperation && { dateOfOperation: f.dateOfOperation }),
        ...(f.diagnosis.trim() && { diagnosis: f.diagnosis.trim() }),
        ...(f.histopathology.trim() && { histopathology: f.histopathology.trim() }),
        ...(f.anastomosisType.trim() && { anastomosisType: f.anastomosisType.trim() }),
        ...(f.procedureHospitalId && { procedureHospitalId: f.procedureHospitalId }),
      });
      return true;
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not save your details.');
      return false;
    }
  }

  async function onSave() {
    setBusy(true);
    if (await save()) setNote('Your details were saved.');
    setBusy(false);
  }

  async function onReapply() {
    setBusy(true);
    if (await save()) {
      try {
        await onboardingApi.reapply();
        await refresh();
        setNote('Your application was sent for review again.');
      } catch (err) {
        setError(err instanceof ApiError ? err.message : 'Could not re-apply. Try again later.');
      }
    }
    setBusy(false);
  }

  async function signOut() {
    try {
      await authApi.signOut();
    } catch {
      // Clear locally even if the server call fails.
    }
    clearSession();
    navigate('/welcome', { replace: true });
  }

  return (
    <div
      style={{
        maxWidth: '560px',
        margin: '0 auto',
        padding: '32px 16px',
        display: 'grid',
        gap: '16px',
      }}
    >
      <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <h1 style={{ fontSize: '26px', fontWeight: 700 }}>{branding.appName}</h1>
        <Button variant="ghost" onClick={() => void signOut()}>
          Sign out
        </Button>
      </header>
      {statusError && <p role="alert">{statusError}</p>}
      <ApplicationStatusCard status={status} />
      <Card>
        <h2 style={{ fontSize: '18px', fontWeight: 700, marginBottom: '12px' }}>Your details</h2>
        <div style={{ display: 'grid', gap: '12px' }}>
          <TextField label="Full name" value={f.name} onChange={set('name')} />
          <TextField
            label="Age (years)"
            inputMode="numeric"
            value={f.ageYears}
            onChange={set('ageYears')}
          />
          <label style={{ display: 'grid', gap: '8px', fontWeight: 600 }}>
            Sex
            <select value={f.sex} onChange={set('sex')}>
              <option value="M">Male</option>
              <option value="F">Female</option>
              <option value="O">Other</option>
            </select>
          </label>
          <TextField label="MAX ID" value={f.maxId} onChange={set('maxId')} />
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
          <label style={{ display: 'grid', gap: '8px', fontWeight: 600 }}>
            Hospital of operation
            <select value={f.procedureHospitalId} onChange={set('procedureHospitalId')}>
              <option value="">Select a hospital</option>
              {hospitals.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.hospitalName}
                </option>
              ))}
            </select>
          </label>
        </div>
        {error && (
          <p role="alert" style={{ color: 'var(--color-danger)', marginTop: '10px' }}>
            {error}
          </p>
        )}
        {note && (
          <p role="status" style={{ marginTop: '10px' }}>
            {note}
          </p>
        )}
        <div style={{ display: 'flex', gap: '12px', marginTop: '16px' }}>
          <Button variant="secondary" disabled={busy} onClick={() => void onSave()}>
            Save details
          </Button>
          {status?.status === 'rejected' && (
            <Button disabled={busy} onClick={() => void onReapply()}>
              Re-apply
            </Button>
          )}
        </div>
      </Card>
    </div>
  );
}
