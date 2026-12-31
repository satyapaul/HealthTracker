import { useCallback, useEffect, useState } from 'react';
import { Button, Card, TextField } from '../../ui';
import { adminApi } from '../../api/endpoints';
import { ApiError } from '../../api/client';
import type { HospitalRecord } from '../../api/types';

const TYPES = ['general', 'specialty', 'clinic', 'daycare'];

/** Admin: browse the hospital registry, add a hospital, activate or deactivate. */
export function HospitalRegistryPage() {
  const [hospitals, setHospitals] = useState<HospitalRecord[] | null>(null);
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [type, setType] = useState('general');
  const [addressLine1, setAddressLine1] = useState('');
  const [city, setCity] = useState('');
  const [country, setCountry] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setHospitals((await adminApi.listHospitals()).hospitals);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not load hospitals.');
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  async function run(action: () => Promise<unknown>, fallback: string) {
    setBusy(true);
    setError(null);
    try {
      await action();
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : fallback);
    } finally {
      setBusy(false);
    }
  }

  async function create() {
    await run(
      () =>
        adminApi.createHospital({
          hospitalCode: code.trim(),
          hospitalName: name.trim(),
          hospitalType: type,
          addressLine1: addressLine1.trim(),
          city: city.trim(),
          country: country.trim(),
        }),
      'Could not add the hospital.'
    );
    setCode('');
    setName('');
    setAddressLine1('');
    setCity('');
    setCountry('');
  }

  return (
    <div style={{ display: 'grid', gap: '16px' }}>
      <h1 style={{ fontSize: '26px', fontWeight: 700 }}>Hospital Registry</h1>
      <Card>
        <div style={{ display: 'grid', gap: '12px' }}>
          <TextField label="Hospital code" value={code} onChange={(e) => setCode(e.target.value)} />
          <TextField label="Hospital name" value={name} onChange={(e) => setName(e.target.value)} />
          <label style={{ display: 'grid', gap: '6px', fontWeight: 600 }}>
            Type
            <select
              value={type}
              onChange={(e) => setType(e.target.value)}
              style={{ padding: '12px', fontSize: '16px' }}
            >
              {TYPES.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          </label>
          <TextField
            label="Address line 1"
            value={addressLine1}
            onChange={(e) => setAddressLine1(e.target.value)}
          />
          <TextField label="City" value={city} onChange={(e) => setCity(e.target.value)} />
          <TextField label="Country" value={country} onChange={(e) => setCountry(e.target.value)} />
          <Button
            disabled={
              busy ||
              !code.trim() ||
              !name.trim() ||
              !addressLine1.trim() ||
              !city.trim() ||
              !country.trim()
            }
            onClick={() => void create()}
          >
            Add hospital
          </Button>
          {error && (
            <p role="alert" style={{ color: 'var(--color-danger)' }}>
              {error}
            </p>
          )}
        </div>
      </Card>
      {!hospitals && !error && <p style={{ color: 'var(--color-text-muted)' }}>Loading…</p>}
      {(hospitals ?? []).map((h) => (
        <Card key={h.id} padding={4}>
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: '12px',
            }}
          >
            <div>
              <strong>{h.hospitalName}</strong>
              <div style={{ color: 'var(--color-text-muted)', fontSize: '14px' }}>
                {h.hospitalCode} · {h.hospitalType}
                {h.city ? ` · ${h.city}` : ''} · {h.status}
              </div>
            </div>
            {h.hospitalType !== 'virtual' && (
              <Button
                variant="secondary"
                disabled={busy}
                onClick={() =>
                  void run(
                    () =>
                      adminApi.setHospitalStatus(
                        h.id,
                        h.status === 'active' ? 'inactive' : 'active'
                      ),
                    'Could not change the hospital status.'
                  )
                }
              >
                {h.status === 'active' ? 'Deactivate' : 'Activate'}
              </Button>
            )}
          </div>
        </Card>
      ))}
    </div>
  );
}
