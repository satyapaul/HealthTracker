import { describe, expect, it, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { RequireAuth, homePathForRole } from './RequireAuth';
import { clearSession, setSession } from '../api/session';

afterEach(() => clearSession());

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route
          path="/app/home"
          element={
            <RequireAuth roles={['patient']}>
              <p>portal</p>
            </RequireAuth>
          }
        />
        <Route
          path="/doctor"
          element={
            <RequireAuth roles={['doctor']}>
              <p>doctor portal</p>
            </RequireAuth>
          }
        />
        <Route
          path="/application"
          element={
            <RequireAuth roles={['patient', 'doctor']} allowPending>
              <p>application</p>
            </RequireAuth>
          }
        />
      </Routes>
    </MemoryRouter>
  );
}

describe('RequireAuth status gate', () => {
  it('sends a pending patient to the application screen instead of portal tabs', () => {
    setSession({ token: 't', role: 'patient', patientId: 'p', accountStatus: 'pending_review' });
    renderAt('/app/home');
    expect(screen.getByText('application')).toBeInTheDocument();
  });

  it('sends a rejected doctor to the application screen instead of the doctor portal', () => {
    setSession({ token: 't', role: 'doctor', accountStatus: 'rejected' });
    renderAt('/doctor');
    expect(screen.getByText('application')).toBeInTheDocument();
  });

  it('lets an active patient into the portal', () => {
    setSession({ token: 't', role: 'patient', patientId: 'p' });
    renderAt('/app/home');
    expect(screen.getByText('portal')).toBeInTheDocument();
  });

  it('homePathForRole keeps admins on /admin and pending users on /application', () => {
    expect(homePathForRole('admin')).toBe('/admin');
    expect(homePathForRole('patient', 'rejected')).toBe('/application');
    expect(homePathForRole('doctor', 'pending_review')).toBe('/application');
  });
});
