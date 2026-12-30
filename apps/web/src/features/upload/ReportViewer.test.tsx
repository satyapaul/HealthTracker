import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { LabReportList } from './ReportViewer';
import { stubApi } from '../../test/api-stub';
const att = (id: string, scanStatus: string, name: string, mimeType = 'application/pdf') => ({
  id,
  followUpRowId: 'r1',
  originalFilename: name,
  mimeType,
  fileSizeBytes: null,
  scanStatus,
  createdAt: '2026-01-01T00:00:00Z',
});
afterEach(() => vi.restoreAllMocks());
describe('LabReportList', () => {
  it('opens a clean PDF in an inline viewer with new-tab and download fallbacks', async () => {
    const { calls } = stubApi((url) => {
      if (url === '/followup/rows/r1/attachments')
        return { attachments: [att('a1', 'clean', 'cbc.pdf')] };
      if (url.startsWith('/followup/rows/r1/attachments/a1/url'))
        return {
          url: 'https://files.test/x?sig=1',
          mimeType: 'application/pdf',
          originalFilename: 'cbc.pdf',
          attachmentId: 'a1',
          expiresAt: 'x',
          disposition: 'inline',
        };
      return {};
    });
    render(<LabReportList rowId="r1" />);
    expect(await screen.findByText('cbc.pdf')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'View cbc.pdf' }));
    const frame = await screen.findByTitle('Lab report: cbc.pdf');
    expect(frame).toHaveAttribute('src', 'https://files.test/x?sig=1');
    expect(screen.getByRole('link', { name: 'Open in new tab' })).toHaveAttribute(
      'target',
      '_blank'
    );
    await userEvent.click(screen.getByRole('button', { name: 'Download' }));
    expect(calls.some((c) => c.url.includes('disposition=attachment'))).toBe(true);
  });
  it('renders images inline', async () => {
    stubApi((url) => {
      if (url === '/followup/rows/r1/attachments')
        return { attachments: [att('a2', 'clean', 'scan.png', 'image/png')] };
      return { url: 'https://files.test/i', mimeType: 'image/png' };
    });
    render(<LabReportList rowId="r1" />);
    await userEvent.click(await screen.findByRole('button', { name: 'View scan.png' }));
    expect(await screen.findByAltText('Lab report: scan.png')).toBeInTheDocument();
  });
  it('shows pending and quarantined reports without a way to open them', async () => {
    const { calls } = stubApi((url) =>
      url === '/followup/rows/r1/attachments'
        ? { attachments: [att('p', 'pending', 'wait.pdf'), att('q', 'quarantined', 'bad.pdf')] }
        : {}
    );
    render(<LabReportList rowId="r1" />);
    expect(await screen.findByText('Scanning…')).toBeInTheDocument();
    expect(screen.getByText('Quarantined')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^View/ })).not.toBeInTheDocument();
    expect(calls.some((c) => c.url.endsWith('/url'))).toBe(false);
  });
});
