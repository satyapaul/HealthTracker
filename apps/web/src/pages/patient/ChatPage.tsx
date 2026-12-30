import { useEffect, useState } from 'react';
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
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!patientId) {
      setLoaded(true);
      return;
    }
    let active = true;
    chatApi
      .listThreads(patientId)
      .then((r) => {
        if (!active) return;
        setThreadId(r.threads.find((t) => t.threadType === 'patient_care_team')?.id ?? null);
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
      {loaded && !error && !threadId && (
        <Card>
          <p style={{ color: 'var(--color-text-muted)' }}>
            Your conversation with the care team starts after your first follow-up is reviewed.
          </p>
        </Card>
      )}
      {threadId && <ChatThread threadId={threadId} viewerRole={viewerRole} />}
    </div>
  );
}
