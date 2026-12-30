import { useCallback, useEffect, useState } from 'react';
import { Button, Card } from '../../ui';
import { attachmentApi, uploadAttachment } from '../../api/endpoints';
import { ApiError } from '../../api/client';
import type { Attachment } from '../../api/types';

const SCAN_LABEL: Record<Attachment['scanStatus'], string> = {
  pending: 'Scanning…',
  clean: 'Scan clean',
  quarantined: 'Quarantined',
};

/** Pick lab-report files, upload them to a follow-up row, and show scan status. */
export function AttachmentUploader({ rowId }: { rowId: string }) {
  const [items, setItems] = useState<Attachment[]>([]);
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setItems((await attachmentApi.list(rowId)).attachments);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not load reports.');
    }
  }, [rowId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Re-check while any scan is still pending.
  useEffect(() => {
    if (!items.some((a) => a.scanStatus === 'pending')) return;
    const t = setTimeout(() => void refresh(), 3000);
    return () => clearTimeout(t);
  }, [items, refresh]);

  async function upload() {
    setBusy(true);
    setError(null);
    try {
      for (const f of files) await uploadAttachment(rowId, f);
      setFiles([]);
      await refresh();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Upload failed.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
      <Card>
        <label htmlFor="report-files" style={{ fontWeight: 600 }}>
          Lab report files (PDF or image)
        </label>
        <input
          id="report-files"
          type="file"
          multiple
          accept="application/pdf,image/png,image/jpeg"
          onChange={(e) => setFiles(Array.from(e.target.files ?? []))}
          style={{ display: 'block', marginTop: '10px' }}
        />
        <Button
          style={{ marginTop: '14px' }}
          disabled={busy || files.length === 0}
          onClick={() => void upload()}
        >
          {busy ? 'Uploading…' : 'Upload'}
        </Button>
        {error && (
          <p role="alert" style={{ color: 'var(--color-danger)', marginTop: '10px' }}>
            {error}
          </p>
        )}
      </Card>
      <section aria-label="Uploaded reports" style={{ display: 'grid', gap: '8px' }}>
        {items.length === 0 && (
          <p style={{ color: 'var(--color-text-muted)' }}>No reports uploaded yet.</p>
        )}
        {items.map((a) => (
          <Card key={a.id} padding={4}>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: '12px' }}>
              <span>{a.originalFilename}</span>
              <strong>{SCAN_LABEL[a.scanStatus]}</strong>
            </div>
          </Card>
        ))}
      </section>
    </div>
  );
}
