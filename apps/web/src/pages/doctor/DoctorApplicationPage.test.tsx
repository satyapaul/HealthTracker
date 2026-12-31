import { describe, expect, it, vi, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { DoctorApplicationPage } from './DoctorApplicationPage';
import { clearSession, setSession } from '../../api/session';
import { stubApi } from '../../test/api-stub';

afterEach(() => {
  clearSession();
  vi.restoreAllMocks();
});

describe('DoctorApplicationPage', () => {
  it('shows the reason, submits the profile, then re-applies', async () => {
    setSession({ token: 't', role: 'doctor', accountStatus: 'rejected' });
    const { calls } = stubApi((url) => {
      if (url === '/onboarding/status')
        return { status: 'rejected', role: 'doctor', rejectionReason: 'Unknown hospital' };
      if (url === '/onboarding/hospitals')
        return { hospitals: [{ id: 'h1', hospitalName: 'City' }] };
      if (url === '/onboarding/doctor-profile') return { submitted: true };
      if (url === '/onboarding/reapply') return { status: 'pending_review' };
      return null;
    });
    render(
      <MemoryRouter>
        <DoctorApplicationPage />
      </MemoryRouter>
    );
    expect(await screen.findByTestId('rejection-reason')).toHaveTextContent('Unknown hospital');
    await userEvent.type(screen.getByLabelText('Display name'), 'Dr Example');
    await userEvent.selectOptions(await screen.findByLabelText('Hospital'), 'h1');
    await userEvent.click(screen.getByRole('button', { name: 'Re-apply' }));
    await waitFor(() => expect(calls.some((c) => c.url === '/onboarding/reapply')).toBe(true));
    const put = calls.find((c) => c.url === '/onboarding/doctor-profile')!;
    expect(put.method).toBe('PUT');
    expect(put.body).toMatchObject({ displayName: 'Dr Example', hospitalId: 'h1' });
  });
  it('pins the Virtual Hospital first in the hospital select', async () => {
    setSession({ token: 't', role: 'doctor', accountStatus: 'pending_review' });
    stubApi((url) => {
      if (url === '/onboarding/status')
        return { status: 'pending_review', role: 'doctor', rejectionReason: null };
      if (url === '/onboarding/hospitals')
        return {
          hospitals: [
            { id: 'h1', hospitalName: 'City' },
            { id: '00000000-0000-0000-0000-000000000000', hospitalName: 'Virtual Hospital' },
          ],
        };
      return null;
    });
    render(
      <MemoryRouter>
        <DoctorApplicationPage />
      </MemoryRouter>
    );
    const select = await screen.findByLabelText('Hospital');
    await waitFor(() => expect(select.querySelectorAll('option')).toHaveLength(3));
    expect(select.querySelectorAll('option')[1]).toHaveTextContent(
      'Virtual / Remote Consultation (no physical hospital)'
    );
  });
});
