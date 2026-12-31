import { describe, expect, it, vi, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { ReviewQueuePage } from './ReviewQueuePage';
import { stubApi } from '../../test/api-stub';

afterEach(() => vi.restoreAllMocks());

const entry = {
  userId: 'u1',
  role: 'doctor',
  status: 'pending_review',
  displayName: 'Dr New',
  phoneNumber: '+919999900033',
  createdAt: '2026-01-01T00:00:00Z',
  lastReason: null,
  patient: null,
  doctor: { hospitalId: 'h1', hospitalName: 'City Hospital', roleAtHospital: 'Surgeon' },
  possibleDuplicate: true,
};

describe('ReviewQueuePage', () => {
  it('warns about duplicates, approves, and blocks reject without a reason', async () => {
    const { calls } = stubApi((url) => {
      if (url.startsWith('/admin/onboarding/queue')) return { items: [entry] };
      return { userId: 'u1', status: 'active' };
    });
    render(
      <MemoryRouter>
        <ReviewQueuePage />
      </MemoryRouter>
    );
    expect(await screen.findByText('Dr New')).toBeInTheDocument();
    expect(screen.getByRole('note')).toHaveTextContent(/possible duplicate/i);

    await userEvent.click(screen.getByRole('button', { name: 'Reject' }));
    const confirm = screen.getByRole('button', { name: 'Confirm rejection' });
    expect(confirm).toBeDisabled();
    await userEvent.type(screen.getByLabelText('Reason for rejection'), '   ');
    expect(confirm).toBeDisabled();
    await userEvent.type(screen.getByLabelText('Reason for rejection'), 'Hospital not found');
    expect(confirm).toBeEnabled();
    await userEvent.click(confirm);
    await waitFor(() =>
      expect(calls.find((c) => c.url === '/admin/onboarding/u1/reject')!.body).toEqual({
        reason: 'Hospital not found',
      })
    );
  });

  it('flags a Virtual Hospital applicant with a Virtual badge', async () => {
    stubApi((url) =>
      url.startsWith('/admin/onboarding/queue')
        ? {
            items: [
              {
                ...entry,
                doctor: {
                  hospitalId: '00000000-0000-0000-0000-000000000000',
                  hospitalName: 'Virtual Hospital',
                  roleAtHospital: null,
                },
              },
            ],
          }
        : {}
    );
    render(
      <MemoryRouter>
        <ReviewQueuePage />
      </MemoryRouter>
    );
    expect(await screen.findByText('Virtual')).toBeInTheDocument();
  });
  it('approves a pending user', async () => {
    const { calls } = stubApi((url) =>
      url.startsWith('/admin/onboarding/queue')
        ? { items: [entry] }
        : { userId: 'u1', status: 'active' }
    );
    render(
      <MemoryRouter>
        <ReviewQueuePage />
      </MemoryRouter>
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    await waitFor(() =>
      expect(
        calls.some((c) => c.url === '/admin/onboarding/u1/approve' && c.method === 'POST')
      ).toBe(true)
    );
  });
});
