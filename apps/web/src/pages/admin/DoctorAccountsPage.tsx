import { useCallback, useEffect, useState } from 'react';
import { Button, Card, TextField } from '../../ui';
import { adminApi } from '../../api/endpoints';
import { ApiError } from '../../api/client';
import type { DoctorAccount } from '../../api/types';

/** Admin: list doctor accounts and create new ones (sign-in is by phone OTP). */
export function DoctorAccountsPage() {
  const [doctors, setDoctors] = useState<DoctorAccount[] | null>(null);
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setDoctors((await adminApi.listDoctors()).doctors);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not load doctors.');
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  async function create() {
    setBusy(true);
    setError(null);
    try {
      await adminApi.createDoctor({
        displayName: name.trim(),
        phoneNumber: phone.trim(),
        email: email.trim() || undefined,
      });
      setName('');
      setPhone('');
      setEmail('');
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not create the doctor account.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div style={{ display: 'grid', gap: '16px' }}>
      <h1 style={{ fontSize: '26px', fontWeight: 700 }}>Doctor Accounts</h1>
      <Card>
        <div style={{ display: 'grid', gap: '12px' }}>
          <TextField label="Full name" value={name} onChange={(e) => setName(e.target.value)} />
          <TextField
            label="Phone (E.164, e.g. +919999900000)"
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
          />
          <TextField
            label="Email (optional)"
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
          <Button disabled={busy || !name.trim() || !phone.trim()} onClick={() => void create()}>
            {busy ? 'Creating…' : 'Create doctor'}
          </Button>
          {error && (
            <p role="alert" style={{ color: 'var(--color-danger)' }}>
              {error}
            </p>
          )}
        </div>
      </Card>
      {!doctors && !error && <p style={{ color: 'var(--color-text-muted)' }}>Loading…</p>}
      {doctors?.length === 0 && <p style={{ color: 'var(--color-text-muted)' }}>No doctors yet.</p>}
      {(doctors ?? []).map((d) => (
        <Card key={d.id} padding={4}>
          <div style={{ display: 'flex', justifyContent: 'space-between' }}>
            <strong>{d.displayName}</strong>
            <span style={{ color: 'var(--color-text-muted)' }}>{d.status}</span>
          </div>
          <span style={{ color: 'var(--color-text-muted)', fontSize: '14px' }}>
            {d.phoneNumber}
          </span>
        </Card>
      ))}
    </div>
  );
}
