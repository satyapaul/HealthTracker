import { Card, Pill } from '../../ui';
import { branding } from '../../config/branding';
import type { OnboardingStatus } from '../../api/types';

/** Under-review notice, or the rejection reason with a prompt to fix and re-apply. */
export function ApplicationStatusCard({ status }: { status: OnboardingStatus | null }) {
  if (!status) return <p style={{ color: 'var(--color-text-muted)' }}>Loading…</p>;
  if (status.status === 'rejected') {
    return (
      <Card>
        <Pill tone="neutral">Not approved</Pill>
        <h2 style={{ fontSize: '20px', fontWeight: 700, marginTop: '10px' }}>
          Your application needs changes
        </h2>
        <p style={{ marginTop: '8px', color: 'var(--color-text-muted)' }}>
          Reason from the reviewer:
        </p>
        <blockquote
          data-testid="rejection-reason"
          style={{
            margin: '6px 0 0',
            padding: '10px 12px',
            background: 'var(--color-surface-accent)',
          }}
        >
          {status.rejectionReason ?? 'No reason was recorded.'}
        </blockquote>
        <p style={{ marginTop: '10px', color: 'var(--color-text-muted)' }}>
          Update your details below, then re-apply.
        </p>
      </Card>
    );
  }
  return (
    <Card accent>
      <Pill tone="primary">Under review</Pill>
      <h2 style={{ fontSize: '20px', fontWeight: 700, marginTop: '10px' }}>
        Your application is under review
      </h2>
      <p style={{ marginTop: '8px', color: 'var(--color-text-muted)' }}>
        A {branding.appName} administrator will review your details. You can keep your details up to
        date while you wait.
      </p>
    </Card>
  );
}
