import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Button, Card, TextField } from '../../ui';
import { onboardingApi } from '../../api/endpoints';
import { ApiError } from '../../api/client';
import type { DoctorSearchResult } from '../../api/types';

/** Find your doctor: search by name, connect to one. Results show name and hospital only. */
export function FindDoctorPage() {
  const [q, setQ] = useState('');
  const [results, setResults] = useState<DoctorSearchResult[] | null>(null);
  const [connectedId, setConnectedId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const term = q.trim();

  async function search() {
    setBusy(true);
    setError(null);
    try {
      const r = await onboardingApi.searchDoctors(term);
      setResults(r.doctors);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Search failed. Try again.');
    } finally {
      setBusy(false);
    }
  }

  async function connect(doctorId: string) {
    setBusy(true);
    setError(null);
    try {
      await onboardingApi.connectDoctor(doctorId);
      setConnectedId(doctorId);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not connect. Try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      <h1 style={{ fontSize: '26px', fontWeight: 700 }}>Find your doctor</h1>
      <TextField
        label="Doctor's name"
        placeholder="At least 2 letters"
        value={q}
        onChange={(e) => setQ(e.target.value)}
      />
      <Button disabled={busy || term.length < 2} onClick={() => void search()}>
        Search
      </Button>
      {error && <p role="alert">{error}</p>}
      {connectedId && (
        <Card accent>
          <p role="status" style={{ fontWeight: 700 }}>
            You are connected to your doctor.
          </p>
          <Link to="/app/care-team" style={{ color: 'var(--color-primary)' }}>
            View your care team
          </Link>
        </Card>
      )}
      {results?.length === 0 && (
        <Card>
          <p style={{ color: 'var(--color-text-muted)' }}>No doctors match that name.</p>
        </Card>
      )}
      {!connectedId &&
        (results ?? []).map((d) => (
          <Card key={d.doctorId}>
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: '12px',
              }}
            >
              <div>
                <p style={{ fontWeight: 700 }}>{d.displayName}</p>
                <p style={{ color: 'var(--color-text-muted)', fontSize: '14px' }}>
                  {d.hospitalName}
                </p>
              </div>
              <Button disabled={busy} onClick={() => void connect(d.doctorId)}>
                Connect
              </Button>
            </div>
          </Card>
        ))}
    </div>
  );
}
