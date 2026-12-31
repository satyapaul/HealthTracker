import { useCallback, useEffect, useState } from 'react';
import { Button, Card } from '../../ui';
import { adminApi } from '../../api/endpoints';
import { ApiError } from '../../api/client';
import type { ReviewQueueEntry } from '../../api/types';
import { isVirtualHospital } from '../../features/hospitals/virtual-hospital';

type Tab = 'pending_review' | 'rejected';

/** Admin: review self sign-ups. Approve, or reject with a required reason. */
export function ReviewQueuePage() {
  const [tab, setTab] = useState<Tab>('pending_review');
  const [items, setItems] = useState<ReviewQueueEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (t: Tab) => {
    setItems(null);
    setError(null);
    try {
      setItems((await adminApi.reviewQueue(t)).items);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not load the review queue.');
    }
  }, []);

  useEffect(() => {
    void load(tab);
  }, [tab, load]);

  return (
    <div style={{ display: 'grid', gap: '16px' }}>
      <h1 style={{ fontSize: '24px', fontWeight: 700 }}>Review queue</h1>
      <div role="tablist" style={{ display: 'flex', gap: '8px' }}>
        {(['pending_review', 'rejected'] as const).map((t) => (
          <Button
            key={t}
            role="tab"
            aria-selected={tab === t}
            variant={tab === t ? 'primary' : 'secondary'}
            onClick={() => setTab(t)}
          >
            {t === 'pending_review' ? 'Pending' : 'Rejected'}
          </Button>
        ))}
      </div>
      {error && <p role="alert">{error}</p>}
      {!items && !error && <p style={{ color: 'var(--color-text-muted)' }}>Loading…</p>}
      {items?.length === 0 && (
        <Card>
          <p style={{ color: 'var(--color-text-muted)' }}>Nothing to review.</p>
        </Card>
      )}
      {(items ?? []).map((e) => (
        <ReviewCard
          key={e.userId}
          entry={e}
          canDecide={tab === 'pending_review'}
          onDone={() => load(tab)}
        />
      ))}
    </div>
  );
}

function VirtualBadge() {
  return (
    <span
      style={{
        marginLeft: '6px',
        padding: '2px 8px',
        borderRadius: 'var(--radius-md)',
        background: 'var(--color-surface-accent)',
        color: 'var(--color-primary)',
        fontSize: '12px',
        fontWeight: 700,
      }}
    >
      Virtual
    </span>
  );
}
function ReviewCard({
  entry,
  canDecide,
  onDone,
}: {
  entry: ReviewQueueEntry;
  canDecide: boolean;
  onDone: () => void | Promise<void>;
}) {
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const name = entry.patient?.name ?? entry.displayName ?? 'Unnamed';
  const p = entry.patient;

  async function decide(fn: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await onDone();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not save the decision.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <p style={{ fontWeight: 700 }}>
        {name}{' '}
        <span style={{ color: 'var(--color-text-muted)', fontWeight: 400 }}>({entry.role})</span>
      </p>
      <p style={{ color: 'var(--color-text-muted)', fontSize: '14px' }}>
        {entry.phoneNumber ?? 'No phone'}
      </p>
      {entry.possibleDuplicate && (
        <p role="note" style={{ marginTop: '6px', fontWeight: 600 }}>
          Possible duplicate: another account has matching details.
        </p>
      )}
      {entry.doctor && (
        <p style={{ marginTop: '6px' }}>
          Hospital: {entry.doctor.hospitalName ?? 'Not submitted'}
          {isVirtualHospital(entry.doctor.hospitalId) && <VirtualBadge />}
          {entry.doctor.roleAtHospital ? ` · ${entry.doctor.roleAtHospital}` : ''}
        </p>
      )}
      {p && isVirtualHospital(p.procedureHospitalId) && (
        <p style={{ marginTop: '6px' }}>
          Hospital of operation: <VirtualBadge />
        </p>
      )}
      {p && (
        <p style={{ marginTop: '6px', fontSize: '14px' }}>
          {[
            p.maxId,
            p.ageYears != null ? `${p.ageYears} y` : null,
            p.sex,
            p.diagnosis,
            p.dateOfOperation,
          ]
            .filter(Boolean)
            .join(' · ')}
        </p>
      )}
      {!canDecide && entry.lastReason && (
        <p style={{ marginTop: '6px' }}>Rejection reason: {entry.lastReason}</p>
      )}
      {error && <p role="alert">{error}</p>}
      {canDecide && !rejecting && (
        <div style={{ display: 'flex', gap: '12px', marginTop: '12px' }}>
          <Button
            disabled={busy}
            onClick={() => void decide(() => adminApi.approveUser(entry.userId))}
          >
            Approve
          </Button>
          <Button variant="secondary" disabled={busy} onClick={() => setRejecting(true)}>
            Reject
          </Button>
        </div>
      )}
      {canDecide && rejecting && (
        <div style={{ display: 'grid', gap: '8px', marginTop: '12px' }}>
          <label style={{ display: 'grid', gap: '6px', fontWeight: 600 }}>
            Reason for rejection
            <textarea
              rows={3}
              maxLength={500}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
          </label>
          <div style={{ display: 'flex', gap: '12px' }}>
            <Button
              disabled={busy || reason.trim() === ''}
              onClick={() => void decide(() => adminApi.rejectUser(entry.userId, reason.trim()))}
            >
              Confirm rejection
            </Button>
            <Button variant="ghost" disabled={busy} onClick={() => setRejecting(false)}>
              Cancel
            </Button>
          </div>
        </div>
      )}
    </Card>
  );
}
