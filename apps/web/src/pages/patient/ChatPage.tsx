import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Card } from '../../ui';
import { useSession } from '../../auth/useSession';
import { chatApi } from '../../api/endpoints';
import { ApiError } from '../../api/client';
import { ChatThread } from '../../features/chat/ChatThread';

/** Patient/caregiver chat with the care team (Chat tab). */
export function ChatPage() {
  const session = useSession();
  const patientId = session?.patientId ?? '';
  const viewerRole = session?.role === 'caregiver' ? 'caregiver' : 'patient';
  const [threadId, setThreadId] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [needsDoctor, setNeedsDoctor] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!patientId) {
      setLoaded(true);
      return;
    }
    let active = true;
    chatApi
      .listThreads(patientId)
      .then(async (r) => {
        const existing = r.threads.find((t) => t.threadType === 'patient_care_team')?.id;
        if (existing) {
          if (active) setThreadId(existing);
          return;
        }
        // No thread yet: create it on demand. A 409 means no doctor is connected yet.
        try {
          const created = await chatApi.ensureCareTeamThread(patientId);
          if (active) setThreadId(created.thread.id);
        } catch (err) {
          if (err instanceof ApiError && err.status === 409) {
            if (active) setNeedsDoctor(true);
            return;
          }
          throw err;
        }
      })
      .catch((err) => {
        if (active) setError(err instanceof ApiError ? err.message : 'Could not load chat.');
      })
      .finally(() => active && setLoaded(true));
    return () => {
      active = false;
    };
  }, [patientId]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      <h1 style={{ fontSize: '26px', fontWeight: 700 }}>Chat</h1>
      {error && (
        <Card>
          <p role="alert">{error}</p>
        </Card>
      )}
      {loaded && !error && !threadId && needsDoctor && (
        <Card>
          <p style={{ color: 'var(--color-text-muted)' }}>
            Find your doctor to start a conversation with your care team.
          </p>
          <Link to="/app/find-doctor" style={{ color: 'var(--color-primary)', fontWeight: 600 }}>
            Find your doctor
          </Link>
        </Card>
      )}
      {threadId && <ChatThread threadId={threadId} viewerRole={viewerRole} />}
    </div>
  );
}
