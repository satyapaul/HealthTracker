import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Card } from '../../ui';
import { patientApi } from '../../api/endpoints';
import { useSession } from '../../auth/useSession';

/** Link to "Find your doctor" for a patient whose care team is still empty. */
export function FindDoctorPrompt() {
  const session = useSession();
  const patientId = session?.role === 'patient' ? session.patientId : undefined;
  const [noDoctor, setNoDoctor] = useState(false);

  useEffect(() => {
    if (!patientId) return;
    let active = true;
    patientApi
      .getCareTeam(patientId)
      .then((r) => active && setNoDoctor(Array.isArray(r.doctors) && r.doctors.length === 0))
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [patientId]);

  if (!noDoctor) return null;
  return (
    <Card accent>
      <p style={{ fontWeight: 700 }}>You have no doctor yet</p>
      <Link to="/app/find-doctor" style={{ color: 'var(--color-primary)', fontWeight: 600 }}>
        Find your doctor
      </Link>
    </Card>
  );
}
