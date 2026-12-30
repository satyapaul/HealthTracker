import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Card } from '../../ui';
import { chatApi, subscribeEvents } from '../../api/endpoints';
import { ApiError } from '../../api/client';
import type { ChatMessage } from '../../api/types';

const POLL_MS = 5000;

/**
 * A single chat thread: message list, composer, live refresh. Refreshes on
 * server-sent events and also polls, so it keeps working when SSE is blocked.
 * `viewerRole` decides which side a message is drawn on.
 */
export function ChatThread({
  threadId,
  viewerRole,
}: {
  threadId: string;
  viewerRole: 'patient' | 'caregiver' | 'doctor';
}) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [text, setText] = useState('');
  const [urgent, setUrgent] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const markedRef = useRef(new Set<string>());

  const load = useCallback(async () => {
    try {
      const { messages: list } = await chatApi.listMessages(threadId);
      setMessages(list);
      // Mark other parties' messages as read once.
      const unread = list
        .filter((m) => m.senderRole !== viewerRole && !markedRef.current.has(m.id))
        .map((m) => m.id);
      if (unread.length > 0) {
        unread.forEach((id) => markedRef.current.add(id));
        chatApi.markRead(threadId, unread).catch(() => undefined);
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not load messages.');
    }
  }, [threadId, viewerRole]);

  useEffect(() => {
    markedRef.current = new Set();
    setMessages([]);
    void load();
    const timer = setInterval(() => void load(), POLL_MS);
    const unsubscribe = subscribeEvents(() => void load());
    return () => {
      clearInterval(timer);
      unsubscribe();
    };
  }, [load]);

  async function send() {
    const body = text.trim();
    if (!body) return;
    setSending(true);
    setError(null);
    try {
      await chatApi.send(threadId, body, urgent ? 'symptom_concern' : 'routine_query');
      setText('');
      setUrgent(false);
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not send the message.');
    } finally {
      setSending(false);
    }
  }

  const mine = (m: ChatMessage) =>
    viewerRole === 'doctor'
      ? m.senderRole === 'doctor'
      : m.senderRole !== 'doctor' && m.senderRole !== 'system';

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
      <div
        role="log"
        aria-label="Messages"
        style={{ display: 'flex', flexDirection: 'column', gap: '8px', minHeight: '240px' }}
      >
        {messages.length === 0 && (
          <p style={{ color: 'var(--color-text-muted)' }}>No messages yet. Say hello.</p>
        )}
        {messages.map((m) =>
          m.senderRole === 'system' ? (
            <Card key={m.id} padding={3}>
              <p style={{ fontSize: '14px' }}>{m.body}</p>
            </Card>
          ) : (
            <div
              key={m.id}
              style={{
                alignSelf: mine(m) ? 'flex-end' : 'flex-start',
                maxWidth: '80%',
                background: mine(m) ? 'var(--color-primary)' : 'var(--color-surface)',
                color: mine(m) ? 'var(--color-on-primary)' : 'var(--color-text)',
                border: '1px solid var(--color-border)',
                borderRadius: 'var(--radius-md)',
                padding: '10px 14px',
              }}
            >
              {m.urgencyFlag === 'symptom_concern' && (
                <strong style={{ display: 'block', fontSize: '12px' }}>Symptom concern</strong>
              )}
              <span>{m.body}</span>
              <span style={{ display: 'block', fontSize: '11px', opacity: 0.75, marginTop: '4px' }}>
                {new Date(m.createdAt).toLocaleString()}
              </span>
            </div>
          )
        )}
      </div>
      {error && (
        <p role="alert" style={{ color: 'var(--color-danger)' }}>
          {error}
        </p>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
        style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}
      >
        <textarea
          aria-label="Message"
          value={text}
          onChange={(e) => setText(e.target.value)}
          rows={3}
          style={{
            border: '1px solid var(--color-border)',
            borderRadius: 'var(--radius-md)',
            padding: '12px',
            fontSize: '16px',
            fontFamily: 'inherit',
          }}
        />
        {viewerRole !== 'doctor' && (
          <label style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
            <input type="checkbox" checked={urgent} onChange={(e) => setUrgent(e.target.checked)} />
            This is a symptom concern
          </label>
        )}
        <Button type="submit" disabled={sending || text.trim() === ''}>
          {sending ? 'Sending…' : 'Send'}
        </Button>
      </form>
    </div>
  );
}
