import { useCallback, useEffect, useState } from 'react';
import { Button, Card } from '../../ui';
import { attachmentApi } from '../../api/endpoints';
import { ApiError } from '../../api/client';
import { runtimeConfig } from '../../config/runtime';
import type { Attachment } from '../../api/types';
export const SCAN_LABEL: Record<Attachment['scanStatus'], string> = {
  pending: 'Scanning…',
  clean: 'Scan clean',
  quarantined: 'Quarantined',
};
const TYPE_LABEL: Record<string, string> = {
  'application/pdf': 'PDF',
  'image/jpeg': 'JPEG image',
  'image/png': 'PNG image',
};
const NARROW_QUERY = '(max-width: 640px)';
/** Signed URLs may be API-relative (local stack); anchor them to the API origin. */
function absoluteUrl(url: string): string {
  return url.startsWith('/') ? `${runtimeConfig.apiBaseUrl}${url}` : url;
}
function formatUploaded(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString();
}
function isNarrow(): boolean {
  return typeof window !== 'undefined' && !!window.matchMedia?.(NARROW_QUERY).matches;
}
interface Opened {
  url: string;
  mimeType: string;
  filename: string;
}
/** One report: metadata, scan status, and an in-app viewer for clean files. */
export function ReportItem({ rowId, attachment }: { rowId: string; attachment: Attachment }) {
  const [opened, setOpened] = useState<Opened | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const clean = attachment.scanStatus === 'clean';
  const fail = (err: unknown) =>
    setError(err instanceof ApiError ? err.message : 'Could not open this report.');
  async function open() {
    setBusy(true);
    setError(null);
    try {
      const res = await attachmentApi.viewUrl(rowId, attachment.id);
      const url = absoluteUrl(res.url);
      if (isNarrow()) {
        // Small screens: the browser's own viewer in a new tab beats a cramped frame.
        window.open(url, '_blank', 'noopener,noreferrer');
      } else {
        setOpened({ url, mimeType: res.mimeType, filename: attachment.originalFilename });
      }
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  }
  async function download() {
    setError(null);
    try {
      const res = await attachmentApi.viewUrl(rowId, attachment.id, 'attachment');
      const a = document.createElement('a');
      a.href = absoluteUrl(res.url);
      a.rel = 'noopener noreferrer';
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch (err) {
      fail(err);
    }
  }
  return (
    <Card padding={4} data-testid="report-item">
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          gap: '12px',
          flexWrap: 'wrap',
          alignItems: 'center',
        }}
      >
        <div style={{ minWidth: 0 }}>
          <div style={{ fontWeight: 600, overflowWrap: 'anywhere' }}>
            {attachment.originalFilename}
          </div>
          <div style={{ color: 'var(--color-text-muted)', fontSize: '13px' }}>
            {TYPE_LABEL[attachment.mimeType] ?? attachment.mimeType}
            {formatUploaded(attachment.createdAt) &&
              ` · Uploaded ${formatUploaded(attachment.createdAt)}`}
          </div>
        </div>
        <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
          <strong
            style={{
              color: attachment.scanStatus === 'quarantined' ? 'var(--color-danger)' : undefined,
            }}
          >
            {SCAN_LABEL[attachment.scanStatus]}
          </strong>
          {clean && (
            <Button
              variant="secondary"
              disabled={busy}
              aria-label={`View ${attachment.originalFilename}`}
              onClick={() => void open()}
            >
              {busy ? 'Opening…' : 'View'}
            </Button>
          )}
        </div>
      </div>
      {!clean && (
        <p style={{ color: 'var(--color-text-muted)', fontSize: '13px', marginTop: '6px' }}>
          {attachment.scanStatus === 'pending'
            ? 'This report can be opened once the safety scan finishes.'
            : 'This report failed the safety scan and cannot be opened.'}
        </p>
      )}
      {error && (
        <p role="alert" style={{ color: 'var(--color-danger)', marginTop: '8px' }}>
          {error}
        </p>
      )}
      {opened && (
        <div style={{ marginTop: '12px' }} aria-label="Report viewer" role="region">
          <div style={{ display: 'flex', gap: '12px', marginBottom: '8px', flexWrap: 'wrap' }}>
            <a href={opened.url} target="_blank" rel="noopener noreferrer">
              Open in new tab
            </a>
            <button
              type="button"
              onClick={() => void download()}
              style={{
                border: 'none',
                background: 'none',
                padding: 0,
                color: 'var(--color-primary)',
                textDecoration: 'underline',
                cursor: 'pointer',
                font: 'inherit',
              }}
            >
              Download
            </button>
            <button
              type="button"
              onClick={() => setOpened(null)}
              style={{
                border: 'none',
                background: 'none',
                padding: 0,
                cursor: 'pointer',
                font: 'inherit',
              }}
            >
              Close
            </button>
          </div>
          {opened.mimeType === 'application/pdf' ? (
            <iframe
              title={`Lab report: ${opened.filename}`}
              src={opened.url}
              style={{
                width: '100%',
                height: '70vh',
                border: '1px solid var(--color-border)',
                borderRadius: 'var(--radius-md)',
              }}
            />
          ) : (
            <img
              src={opened.url}
              alt={`Lab report: ${opened.filename}`}
              style={{ maxWidth: '100%', borderRadius: 'var(--radius-md)' }}
            />
          )}
        </div>
      )}
    </Card>
  );
}
/** All reports on a follow-up row, with viewer; polls while any scan is pending. */
export function LabReportList({ rowId, title = 'Lab reports' }: { rowId: string; title?: string }) {
  const [items, setItems] = useState<Attachment[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(async () => {
    try {
      setItems((await attachmentApi.list(rowId)).attachments ?? []);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not load reports.');
    }
  }, [rowId]);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  useEffect(() => {
    if (!items?.some((a) => a.scanStatus === 'pending')) return;
    const t = setTimeout(() => void refresh(), 3000);
    return () => clearTimeout(t);
  }, [items, refresh]);
  return (
    <section aria-label={title} style={{ display: 'grid', gap: '8px' }}>
      <h2 style={{ fontSize: '18px', fontWeight: 700 }}>{title}</h2>
      {error && (
        <p role="alert" style={{ color: 'var(--color-danger)' }}>
          {error}
        </p>
      )}
      {items && items.length === 0 && (
        <p style={{ color: 'var(--color-text-muted)' }}>No reports uploaded for this follow-up.</p>
      )}
      {items?.map((a) => <ReportItem key={a.id} rowId={rowId} attachment={a} />)}
    </section>
  );
}
