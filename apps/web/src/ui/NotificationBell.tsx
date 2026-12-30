import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { BellIcon } from './icons';
import { notificationApi, subscribeEvents } from '../api/endpoints';
import type { NotificationItem } from '../api/types';

const POLL_MS = 30000;

const LABELS: Record<string, string> = {
  DOCTOR_RESPONDED: 'Your doctor responded to a follow-up',
  FOLLOWUP_SUBMITTED: 'A patient submitted a follow-up',
  ChatMessageReceived: 'You have a new chat message',
  MILESTONE_OVERDUE: 'A follow-up is due',
};

/** In-app route for a notification. Uses opaque ids only; never clinical content. */
export function notificationRoute(n: NotificationItem, role: 'doctor' | 'patient'): string | null {
  const rowId = typeof n.payload.rowId === 'string' ? n.payload.rowId : null;
  const patientId = typeof n.payload.patientId === 'string' ? n.payload.patientId : null;
  if (n.eventType === 'DOCTOR_RESPONDED' && rowId) return `/app/rows/${rowId}/response`;
  if (n.eventType === 'FOLLOWUP_SUBMITTED' && rowId && patientId)
    return `/doctor/patients/${patientId}/rows/${rowId}`;
  if (n.eventType === 'ChatMessageReceived')
    return role === 'doctor' ? '/doctor/chat' : '/app/chat';
  return null;
}

/** Bell with an unread badge and a dropdown list of in-app notifications. */
export function NotificationBell({ role = 'patient' }: { role?: 'doctor' | 'patient' }) {
  const navigate = useNavigate();
  const [items, setItems] = useState<NotificationItem[]>([]);
  const [open, setOpen] = useState(false);

  const load = useCallback(async () => {
    try {
      setItems((await notificationApi.list()).notifications);
    } catch {
      // The bell is best-effort; leave the previous list in place.
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), POLL_MS);
    const unsubscribe = subscribeEvents(() => void load());
    return () => {
      clearInterval(timer);
      unsubscribe();
    };
  }, [load]);

  const unread = items.filter((n) => n.readAt === null).length;

  async function onSelect(n: NotificationItem) {
    setOpen(false);
    if (n.readAt === null) {
      await notificationApi.markRead(n.id).catch(() => undefined);
      void load();
    }
    const to = notificationRoute(n, role);
    if (to) navigate(to);
  }

  return (
    <div style={{ position: 'relative' }}>
      <button
        type="button"
        aria-label={`Notifications${unread ? `, ${unread} unread` : ''}`}
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        style={{
          border: 'none',
          background: 'transparent',
          cursor: 'pointer',
          color: 'var(--color-primary)',
          position: 'relative',
          padding: '6px',
        }}
      >
        <BellIcon size={24} />
        {unread > 0 && (
          <span
            data-testid="bell-badge"
            style={{
              position: 'absolute',
              top: 0,
              right: 0,
              background: 'var(--color-danger)',
              color: '#fff',
              borderRadius: 'var(--radius-pill)',
              fontSize: '11px',
              fontWeight: 700,
              padding: '1px 6px',
            }}
          >
            {unread}
          </span>
        )}
      </button>
      {open && (
        <ul
          aria-label="Notifications"
          style={{
            position: 'absolute',
            right: 0,
            top: '100%',
            zIndex: 30,
            listStyle: 'none',
            margin: 0,
            padding: '8px',
            width: '300px',
            maxHeight: '360px',
            overflowY: 'auto',
            background: 'var(--color-surface)',
            border: '1px solid var(--color-border)',
            borderRadius: 'var(--radius-md)',
          }}
        >
          {items.length === 0 && (
            <li style={{ padding: '8px', color: 'var(--color-text-muted)' }}>No notifications.</li>
          )}
          {items.map((n) => (
            <li key={n.id}>
              <button
                type="button"
                onClick={() => void onSelect(n)}
                style={{
                  width: '100%',
                  textAlign: 'left',
                  border: 'none',
                  background: n.readAt ? 'transparent' : 'var(--color-surface-accent)',
                  borderRadius: 'var(--radius-md)',
                  padding: '10px',
                  cursor: 'pointer',
                  fontWeight: n.readAt ? 400 : 700,
                }}
              >
                {LABELS[n.eventType] ?? 'New notification'}
                <span
                  style={{ display: 'block', fontSize: '12px', color: 'var(--color-text-muted)' }}
                >
                  {new Date(n.createdAt).toLocaleString()}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
