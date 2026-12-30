import { describe, expect, it, vi, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { FindDoctorPage } from './FindDoctorPage';
import { stubApi } from '../../test/api-stub';

afterEach(() => vi.restoreAllMocks());

describe('FindDoctorPage', () => {
  it('renders only name and hospital, and Connect calls the API and shows success', async () => {
    const { calls } = stubApi((url) => {
      if (url.startsWith('/onboarding/doctors'))
        return {
          doctors: [
            {
              doctorId: 'd1',
              displayName: 'Dr Local',
              hospitalId: 'h1',
              hospitalName: 'City Hospital',
              phoneNumber: '+911234567890',
            },
          ],
        };
      return { connected: true };
    });
    const { container } = render(
      <MemoryRouter>
        <FindDoctorPage />
      </MemoryRouter>
    );
    const search = screen.getByRole('button', { name: 'Search' });
    expect(search).toBeDisabled();
    await userEvent.type(screen.getByLabelText("Doctor's name"), 'Dr Lo');
    await userEvent.click(search);
    expect(await screen.findByText('Dr Local')).toBeInTheDocument();
    expect(screen.getByText('City Hospital')).toBeInTheDocument();
    expect(container.textContent).not.toContain('+9112');
    expect(calls.find((c) => c.url.startsWith('/onboarding/doctors'))!.url).toContain('q=Dr+Lo');
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }));
    await waitFor(() =>
      expect(calls.find((c) => c.url === '/onboarding/connect-doctor')!.body).toEqual({
        doctorId: 'd1',
      })
    );
    expect(await screen.findByRole('status')).toHaveTextContent(/connected/i);
  });
});
