import { describe, expect, it, vi, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { WelcomePage } from './WelcomePage';
import { clearSession, getSession } from '../../api/session';
import { stubApi } from '../../test/api-stub';

afterEach(() => {
  clearSession();
  vi.restoreAllMocks();
});

function stubAuth(status: string, role = 'patient') {
  return stubApi((url) => {
    if (url === '/auth/otp/send')
      return { challengeId: 'c1', expiresAt: '2030-01-01T00:00:00Z', resendAfterSeconds: 30 };
    if (url === '/auth/otp/verify')
      return {
        sessionToken: 't',
        expiresAt: '2030-01-01T00:00:00Z',
        user: { id: 'u', role, displayName: 'x' },
      };
    return { id: 'u', role, displayName: 'x', email: null, status, linkedPatientId: 'p1' };
  });
}

async function signIn(pickDoctor: boolean) {
  const user = userEvent.setup();
  render(
    <MemoryRouter>
      <WelcomePage />
    </MemoryRouter>
  );
  expect(screen.getByLabelText('I am a patient')).toBeChecked();
  if (pickDoctor) await user.click(screen.getByLabelText('I am a doctor'));
  await user.type(screen.getByLabelText('Enter Mobile Number'), '9999900011');
  await user.click(screen.getByRole('button', { name: /Send OTP/i }));
  await user.type(await screen.findByLabelText(/Verification code/i), '424242');
  await user.click(screen.getByRole('button', { name: /Verify & Continue/i }));
}

describe('sign-up role choice', () => {
  it('defaults to patient and sends signupRole on verify', async () => {
    const { calls } = stubAuth('pending_review');
    await signIn(false);
    await waitFor(() => expect(calls.some((c) => c.url === '/auth/me')).toBe(true));
    const verify = calls.find((c) => c.url === '/auth/otp/verify')!;
    expect(verify.body).toMatchObject({ signupRole: 'patient' });
  });

  it('sends doctor when chosen and stores the pending hint', async () => {
    const { calls } = stubAuth('pending_review', 'doctor');
    await signIn(true);
    await waitFor(() => expect(getSession()?.accountStatus).toBe('pending_review'));
    const verify = calls.find((c) => c.url === '/auth/otp/verify')!;
    expect(verify.body).toMatchObject({ signupRole: 'doctor' });
  });
});
