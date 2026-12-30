import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button, Card, ArrowLeftIcon } from '../../ui';
import { chatApi, doctorApi, type DoctorPatientEntry } from '../../api/endpoints';
import { ApiError } from '../../api/client';
import type { ChatThreadInfo } from '../../api/types';
import { ChatThread } from '../../features/chat/ChatThread';

const THREAD_LABEL: Record<ChatThreadInfo['threadType'], string> = {
  patient_care_team: 'Patient chat',
  doctor_internal_consult: 'Doctor consult',
};

/** Doctor chat (route /doctor/chat): pick an assigned patient, then a thread. */
export function DoctorChatPage() {
  const navigate = useNavigate();
  const [patients, setPatients] = useState<DoctorPatientEntry[] | null>(null);
  const [patientId, setPatientId] = useState<string | null>(null);
  const [threads, setThreads] = useState<ChatThreadInfo[]>([]);
  const [threadId, setThreadId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    doctorApi
      .listPatients()
      .then((r) => {
        if (!active) return;
        setPatients(r.patients);
        setPatientId(r.patients[0]?.patient.id ?? null);
      })
      .catch((err) => {
        if (active) setError(err instanceof ApiError ? err.message : 'Could not load patients.');
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!patientId) return;
    let active = true;
    setThreads([]);
    setThreadId(null);
    chatApi
      .listThreads(patientId)
      .then((r) => {
        if (!active) return;
        setThreads(r.threads);
        setThreadId(r.threads[0]?.id ?? null);
      })
      .catch((err) => {
        if (active) setError(err instanceof ApiError ? err.message : 'Could not load chat.');
      });
    return () => {
      active = false;
    };
  }, [patientId]);

  return (
    <div
      style={{
        maxWidth: '900px',
        margin: '0 auto',
        padding: '24px 16px',
        display: 'grid',
        gap: '16px',
      }}
    >
      <div>
        <Button
          variant="ghost"
          leading={<ArrowLeftIcon size={18} />}
          onClick={() => navigate('/doctor')}
        >
          Dashboard
        </Button>
      </div>
      <h1 style={{ fontSize: '26px', fontWeight: 700 }}>Chat</h1>
      {error && (
        <Card>
          <p role="alert">{error}</p>
        </Card>
      )}
      {patients?.length === 0 && (
        <p style={{ color: 'var(--color-text-muted)' }}>No patients assigned.</p>
      )}
      {patients && patients.length > 0 && (
        <>
          <label style={{ display: 'grid', gap: '6px', fontWeight: 600 }}>
            Patient
            <select
              value={patientId ?? ''}
              onChange={(e) => setPatientId(e.target.value)}
              style={{ padding: '10px', fontSize: '16px' }}
            >
              {patients.map((p) => (
                <option key={p.patient.id} value={p.patient.id}>
                  {p.patient.name}
                </option>
              ))}
            </select>
          </label>
          <div style={{ display: 'flex', gap: '8px' }}>
            {threads.map((t) => (
              <Button
                key={t.id}
                variant={t.id === threadId ? 'primary' : 'secondary'}
                onClick={() => setThreadId(t.id)}
              >
                {THREAD_LABEL[t.threadType]}
              </Button>
            ))}
          </div>
          {threads.length === 0 && !error && (
            <Card>
              <p style={{ color: 'var(--color-text-muted)' }}>
                No conversation exists for this patient yet.
              </p>
            </Card>
          )}
          {threadId && <ChatThread threadId={threadId} viewerRole="doctor" />}
        </>
      )}
    </div>
  );
}
