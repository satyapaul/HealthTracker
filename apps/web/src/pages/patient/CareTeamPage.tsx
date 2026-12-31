import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Card } from '../../ui';
import { useSession } from '../../auth/useSession';
import { patientApi } from '../../api/endpoints';
import { ApiError } from '../../api/client';
import type { CareTeamMember } from '../../api/types';

/** Care Team tab: the primary doctor and any other assigned doctors. */
export function CareTeamPage() {
  const session = useSession();
  const patientId = session?.patientId ?? '';
  const [doctors, setDoctors] = useState<CareTeamMember[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!patientId) return;
    let active = true;
    patientApi
      .getCareTeam(patientId)
      .then((r) => active && setDoctors(r.doctors))
      .catch((err) => {
        if (active)
          setError(err instanceof ApiError ? err.message : 'Could not load your care team.');
      });
    return () => {
      active = false;
    };
  }, [patientId]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      <h1 style={{ fontSize: '26px', fontWeight: 700 }}>Care Team</h1>
      {error && (
        <Card>
          <p role="alert">{error}</p>
        </Card>
      )}
      {!doctors && !error && <p style={{ color: 'var(--color-text-muted)' }}>Loading…</p>}
      {doctors?.length === 0 && (
        <Card>
          <p style={{ color: 'var(--color-text-muted)' }}>No doctors are assigned yet.</p>
          <Link to="/app/find-doctor" style={{ color: 'var(--color-primary)', fontWeight: 600 }}>
            Find your doctor
          </Link>
        </Card>
      )}
      {(doctors ?? []).map((d, i) => (
        <Card key={d.doctorId} padding={4}>
          <p style={{ fontWeight: 700 }}>
            {d.displayName ?? (d.isPrimary ? 'Primary doctor' : `Doctor ${i + 1}`)}
          </p>
          {d.displayName && (
            <p style={{ fontSize: '14px', marginTop: '2px' }}>
              {d.isPrimary ? 'Primary doctor' : `Doctor ${i + 1}`}
            </p>
          )}
          {d.hospitalName && (
            <p style={{ color: 'var(--color-text-muted)', fontSize: '14px', marginTop: '2px' }}>
              {d.hospitalName}
            </p>
          )}
          <p style={{ color: 'var(--color-text-muted)', fontSize: '14px', marginTop: '2px' }}>
            {d.isPrimary ? 'Owns your case and reviews your follow-ups.' : 'Assigned to your care.'}
          </p>
        </Card>
      ))}
    </div>
  );
}
