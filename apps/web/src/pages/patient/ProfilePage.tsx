import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button, Card, TextField } from '../../ui';
import { useSession } from '../../auth/useSession';
import { authApi, patientApi } from '../../api/endpoints';
import { clearSession } from '../../api/session';
import { ApiError } from '../../api/client';
import type { PatientChart } from '../../api/types';

/**
 * Profile tab: editable contact fields; admin-managed chart fields are shown
 * read-only. Reminder opt-out is stored on the chart.
 */
export function ProfilePage() {
  const session = useSession();
  const navigate = useNavigate();
  const patientId = session?.patientId ?? '';
  const [chart, setChart] = useState<PatientChart | null>(null);
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [whatsapp, setWhatsapp] = useState('');
  const [optOut, setOptOut] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!patientId) return;
    let active = true;
    patientApi
      .getChart(patientId)
      .then((c) => {
        if (!active) return;
        setChart(c);
        setEmail(c.contactEmail ?? '');
        setPhone(c.phoneNumber ?? '');
        setWhatsapp(c.whatsappNumber ?? '');
        setOptOut(Boolean(c.reminderOptOut));
      })
      .catch((err) => {
        if (active)
          setError(err instanceof ApiError ? err.message : 'Could not load your profile.');
      });
    return () => {
      active = false;
    };
  }, [patientId]);

  async function save() {
    setSaving(true);
    setError(null);
    setMessage(null);
    try {
      const body: Parameters<typeof patientApi.updateProfile>[1] = { reminderOptOut: optOut };
      if (email.trim()) body.contactEmail = email.trim();
      if (phone.trim()) body.phoneNumber = phone.trim();
      if (whatsapp.trim()) body.whatsappNumber = whatsapp.trim();
      setChart(await patientApi.updateProfile(patientId, body));
      setMessage('Profile saved.');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not save your profile.');
    } finally {
      setSaving(false);
    }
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

  const readOnly: [string, string | number | null | undefined][] = [
    ['Name', chart?.name],
    ['Record number', chart?.maxId],
    ['Date of operation', chart?.dateOfOperation],
    ['Diagnosis', chart?.diagnosis],
  ];

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      <h1 style={{ fontSize: '26px', fontWeight: 700 }}>Profile</h1>
      <Card>
        <h2 style={{ fontSize: '16px', fontWeight: 700, marginBottom: '8px' }}>
          Managed by your care team
        </h2>
        <dl style={{ display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '6px 16px' }}>
          {readOnly.map(([k, v]) => (
            <div key={k} style={{ display: 'contents' }}>
              <dt style={{ color: 'var(--color-text-muted)' }}>{k}</dt>
              <dd>{v ?? '—'}</dd>
            </div>
          ))}
        </dl>
      </Card>
      <Card>
        <div style={{ display: 'grid', gap: '14px' }}>
          <TextField
            label="Email"
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
          <TextField
            label="Phone number"
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
          />
          <TextField
            label="WhatsApp number"
            value={whatsapp}
            onChange={(e) => setWhatsapp(e.target.value)}
          />
          <label style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
            <input type="checkbox" checked={optOut} onChange={(e) => setOptOut(e.target.checked)} />
            Pause follow-up reminders
          </label>
          <Button onClick={() => void save()} disabled={saving || !chart}>
            {saving ? 'Saving…' : 'Save changes'}
          </Button>
          {message && <p role="status">{message}</p>}
          {error && (
            <p role="alert" style={{ color: 'var(--color-danger)' }}>
              {error}
            </p>
          )}
        </div>
      </Card>
      <Button variant="secondary" onClick={() => void signOut()}>
        Sign out
      </Button>
    </div>
  );
}
