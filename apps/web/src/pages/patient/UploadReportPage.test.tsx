import { describe, expect, it, vi, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { UploadReportPage } from './UploadReportPage';

function ok(data: unknown, status = 200) {
  return {
    ok: true,
    status,
    text: () => Promise.resolve(JSON.stringify({ success: true, data, error: null })),
  } as unknown as Response;
}

afterEach(() => vi.restoreAllMocks());

function renderPage() {
  render(
    <MemoryRouter initialEntries={['/app/rows/r1/upload']}>
      <Routes>
        <Route path="/app/rows/:rowId/upload" element={<UploadReportPage />} />
      </Routes>
    </MemoryRouter>
  );
}

describe('UploadReportPage', () => {
  it('lists existing reports with their scan status', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        ok({
          attachments: [
            {
              id: 'a1',
              followUpRowId: 'r1',
              originalFilename: 'cbc.pdf',
              mimeType: 'application/pdf',
              fileSizeBytes: 10,
              scanStatus: 'clean',
              createdAt: '2026-01-01T00:00:00Z',
            },
          ],
        })
      )
    );
    renderPage();
    expect(await screen.findByText('cbc.pdf')).toBeInTheDocument();
    expect(screen.getByText('Scan clean')).toBeInTheDocument();
  });

  it('presigns, PUTs the file, then confirms', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(ok({ attachments: [] })) // initial list
      .mockResolvedValueOnce(
        ok({ uploadUrl: '/local-storage/k', objectKey: 'k', expiresAt: 'x' }, 201)
      )
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: () => Promise.resolve(''),
      } as unknown as Response)
      .mockResolvedValueOnce(ok({ attachmentId: 'a1', scanStatus: 'pending' }, 201))
      .mockResolvedValue(ok({ attachments: [] }));
    vi.stubGlobal('fetch', fetchMock);
    renderPage();
    const input = await screen.findByLabelText(/Lab report files/i);
    const file = new File(['x'], 'cbc.pdf', { type: 'application/pdf' });
    await userEvent.upload(input, file);
    await userEvent.click(screen.getByRole('button', { name: 'Upload' }));
    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(5));
    const call = (n: number) => fetchMock.mock.calls[n] as unknown as [string, RequestInit];
    expect(call(1)[0]).toContain('/attachments/presign');
    expect(call(2)[0]).toBe('/local-storage/k');
    expect(call(2)[1].method).toBe('PUT');
    expect(call(3)[0]).toContain('/attachments/confirm');
  });
});
