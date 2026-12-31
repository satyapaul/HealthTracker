import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button, Card, TextField } from '../../ui';
import { branding } from '../../config/branding';
import { authApi, onboardingApi } from '../../api/endpoints';
import { ApiError } from '../../api/client';
import { clearSession } from '../../api/session';
import { ApplicationStatusCard } from '../../features/onboarding/ApplicationStatusCard';
import { useApplicationStatus } from '../../features/onboarding/useApplicationStatus';
import type { OnboardingHospital } from '../../api/types';
import { pinVirtualHospital } from '../../features/hospitals/virtual-hospital';

/**
 * Doctor application screen shown while the account is pending review or was
 * rejected: name, hospital and role at the hospital, plus Re-apply when rejected.
 */
export function DoctorApplicationPage() {
  const navigate = useNavigate();
  const { status, error: statusError, refresh } = useApplicationStatus();
  const [hospitals, setHospitals] = useState<OnboardingHospital[]>([]);
  const [f, setF] = useState({ displayName: '', hospitalId: '', roleAtHospital: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    onboardingApi
      .hospitals()
      .then((r) => active && setHospitals(pinVirtualHospital(r.hospitals)))
      .catch((err) => {
        if (active) setError(err instanceof ApiError ? err.message : 'Could not load hospitals.');
      });
    return () => {
      active = false;
    };
  }, []);

  const set = (k: keyof typeof f) => (e: { target: { value: string } }) =>
    setF((s) => ({ ...s, [k]: e.target.value }));
  const valid = f.displayName.trim().length >= 2 && f.hospitalId !== '';

  async function save(): Promise<boolean> {
    setError(null);
    setNote(null);
    try {
      await onboardingApi.doctorProfile({
        displayName: f.displayName.trim(),
        hospitalId: f.hospitalId,
        ...(f.roleAtHospital.trim() && { roleAtHospital: f.roleAtHospital.trim() }),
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
          <TextField label="Display name" value={f.displayName} onChange={set('displayName')} />
          <label style={{ display: 'grid', gap: '8px', fontWeight: 600 }}>
            Hospital
            <select value={f.hospitalId} onChange={set('hospitalId')}>
              <option value="">Select a hospital</option>
              {hospitals.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.hospitalName}
                </option>
              ))}
            </select>
          </label>
          <TextField
            label="Role at hospital"
            value={f.roleAtHospital}
            onChange={set('roleAtHospital')}
          />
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
          <Button variant="secondary" disabled={busy || !valid} onClick={() => void onSave()}>
            Save details
          </Button>
          {status?.status === 'rejected' && (
            <Button disabled={busy || !valid} onClick={() => void onReapply()}>
              Re-apply
            </Button>
          )}
        </div>
      </Card>
    </div>
  );
}
