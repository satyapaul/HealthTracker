import { describe, expect, it, vi, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { ApplicationStatusPage } from './ApplicationStatusPage';
import { clearSession, setSession } from '../../api/session';
import { stubApi } from '../../test/api-stub';

afterEach(() => {
  clearSession();
  vi.restoreAllMocks();
});

const chart = {
  id: 'p1',
  name: 'A Patient',
  ageYears: 0,
  sex: 'M',
  maxId: 'PENDING-abc123',
  dateOfOperation: null,
  diagnosis: null,
  histopathology: null,
  anastomosisType: null,
  procedureHospitalId: null,
};

function stubFor(status: 'pending_review' | 'rejected', rejectionReason: string | null) {
  setSession({ token: 't', role: 'patient', patientId: 'p1', accountStatus: status });
  return stubApi((url, c) => {
    if (url === '/onboarding/status') return { status, role: 'patient', rejectionReason };
    if (url === '/onboarding/hospitals') return { hospitals: [{ id: 'h1', hospitalName: 'City' }] };
    if (url === '/onboarding/reapply') return { status: 'pending_review' };
    if (url === '/patients/p1' && c.method === 'PATCH') return chart;
    return chart;
  });
}

const wrap = () =>
  render(
    <MemoryRouter>
      <ApplicationStatusPage />
    </MemoryRouter>
  );

describe('ApplicationStatusPage', () => {
  it('constrains the operation date and pins the Virtual Hospital first', async () => {
    setSession({ token: 't', role: 'patient', patientId: 'p1', accountStatus: 'rejected' });
    stubApi((url) => {
      if (url === '/onboarding/status')
        return { status: 'rejected', role: 'patient', rejectionReason: 'x' };
      if (url === '/onboarding/hospitals')
        return {
          hospitals: [
            { id: 'h1', hospitalName: 'City' },
            { id: '00000000-0000-0000-0000-000000000000', hospitalName: 'Virtual Hospital' },
          ],
        };
      return chart;
    });
    wrap();
    const date = await screen.findByLabelText('Date of operation');
    expect(date).toHaveAttribute('min', '1900-01-01');
    expect(date).toHaveAttribute('max', new Date().toISOString().slice(0, 10));
    const select = screen.getByLabelText('Hospital of operation');
    await waitFor(() => expect(select.querySelectorAll('option')).toHaveLength(3));
    expect(select.querySelectorAll('option')[1]).toHaveTextContent(
      'Virtual / Remote Consultation (no physical hospital)'
    );
  });
  it('shows the under-review state without a re-apply button', async () => {
    stubFor('pending_review', null);
    wrap();
    expect(await screen.findByText(/application is under review/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Re-apply' })).not.toBeInTheDocument();
  });

  it('shows the rejection reason and re-applies after saving the edited profile', async () => {
    const { calls } = stubFor('rejected', 'MAX ID does not match');
    wrap();
    expect(await screen.findByTestId('rejection-reason')).toHaveTextContent(
      'MAX ID does not match'
    );
    await userEvent.type(screen.getByLabelText('MAX ID'), 'MX-100');
    await userEvent.click(screen.getByRole('button', { name: 'Re-apply' }));
    await waitFor(() =>
      expect(calls.some((c) => c.url === '/onboarding/reapply' && c.method === 'POST')).toBe(true)
    );
    const patch = calls.find((c) => c.url === '/patients/p1' && c.method === 'PATCH')!;
    expect(patch.body).toMatchObject({ maxId: 'MX-100' });
  });
});
