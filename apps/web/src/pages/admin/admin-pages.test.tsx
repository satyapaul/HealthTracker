import { describe, expect, it, vi, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { DoctorAccountsPage } from './DoctorAccountsPage';
import { HospitalRegistryPage } from './HospitalRegistryPage';
import { OnboardPatientPage } from './OnboardPatientPage';
import { stubApi as stub } from '../../test/api-stub';

afterEach(() => vi.restoreAllMocks());
const wrap = (ui: JSX.Element) => render(<MemoryRouter>{ui}</MemoryRouter>);

describe('DoctorAccountsPage', () => {
  it('lists doctors and creates one', async () => {
    const { calls } = stub((url, c) => {
      if (c.method === 'POST') return { doctor: { id: 'd2' } };
      return {
        doctors: [
          { id: 'd1', displayName: 'Dr One', email: null, phoneNumber: '+911', status: 'active' },
        ],
      };
    });
    wrap(<DoctorAccountsPage />);
    expect(await screen.findByText('Dr One')).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Full name'), 'Dr Two');
    await userEvent.type(screen.getByLabelText(/Phone/), '+919999900009');
    await userEvent.click(screen.getByRole('button', { name: 'Create doctor' }));
    await waitFor(() => {
      const post = calls.find((c) => c.url === '/admin/doctors' && c.method === 'POST')!;
      expect(post.body).toMatchObject({
        displayName: 'Dr Two',
        phoneNumber: '+919999900009',
      });
    });
  });
});

describe('HospitalRegistryPage', () => {
  it('lists hospitals and toggles status', async () => {
    const { calls } = stub((url, c) => {
      if (c.method === 'PATCH') return { id: 'h1', status: 'inactive' };
      return {
        hospitals: [
          {
            id: 'h1',
            hospitalCode: 'H1',
            hospitalName: 'City Hospital',
            hospitalType: 'general',
            city: 'Delhi',
            status: 'active',
          },
        ],
      };
    });
    wrap(<HospitalRegistryPage />);
    expect(await screen.findByText('City Hospital')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Deactivate' }));
    await waitFor(() =>
      expect(
        calls.some((c) => c.url === '/admin/hospitals/h1/status' && c.method === 'PATCH')
      ).toBe(true)
    );
  });
});

describe('HospitalRegistryPage add form', () => {
  it('sends address, city and country when adding a hospital', async () => {
    const { calls } = stub((url, c) => {
      if (c.method === 'POST') return { id: 'h2', hospitalCode: 'H2', status: 'active' };
      return { hospitals: [] };
    });
    wrap(<HospitalRegistryPage />);
    await userEvent.type(await screen.findByLabelText('Hospital code'), 'H2');
    await userEvent.type(screen.getByLabelText('Hospital name'), 'New Hospital');
    const add = screen.getByRole('button', { name: 'Add hospital' });
    expect(add).toBeDisabled();
    await userEvent.type(screen.getByLabelText('Address line 1'), '1 Main Road');
    await userEvent.type(screen.getByLabelText('City'), 'Delhi');
    await userEvent.type(screen.getByLabelText('Country'), 'India');
    await userEvent.click(add);
    await waitFor(() => {
      const post = calls.find((c) => c.url === '/admin/hospitals' && c.method === 'POST')!;
      expect(post.body).toMatchObject({
        hospitalCode: 'H2',
        hospitalName: 'New Hospital',
        addressLine1: '1 Main Road',
        city: 'Delhi',
        country: 'India',
      });
    });
  });
});
describe('OnboardPatientPage', () => {
  it('creates the chart, links the phone and assigns the doctor in order', async () => {
    const { calls } = stub((url) => {
      if (url.startsWith('/admin/hospitals'))
        return {
          hospitals: [
            {
              id: 'h1',
              hospitalCode: 'H1',
              hospitalName: 'City',
              hospitalType: 'general',
              city: null,
              status: 'active',
            },
          ],
        };
      if (url === '/admin/doctors')
        return {
          doctors: [
            { id: 'd1', displayName: 'Dr One', email: null, phoneNumber: null, status: 'active' },
          ],
        };
      if (url === '/patients') return { id: 'p9' };
      return {};
    });
    wrap(<OnboardPatientPage />);
    await screen.findByRole('option', { name: 'City' });
    const type = (label: string, v: string) => userEvent.type(screen.getByLabelText(label), v);
    await type('Full name', 'New Pat');
    await type('Age (years)', '40');
    await type('Hospital record number', 'MAX-9');
    await userEvent.type(screen.getByLabelText('Date of operation'), '2026-01-01');
    await type('Diagnosis', 'DCLD');
    await type('Histopathology', 'x');
    await type('Anastomosis type', 'y');
    await type('Contact email', 'a@b.co');
    await type('Patient phone (E.164)', '+919999900050');
    await userEvent.click(screen.getByRole('button', { name: 'Onboard patient' }));
    expect(await screen.findByText(/Patient onboarded/)).toBeInTheDocument();
    expect(calls.slice(-3).map((c) => `${c.method} ${c.url}`)).toEqual([
      'POST /patients',
      'POST /admin/patients/p9/user',
      'POST /admin/patients/p9/assignments',
    ]);
  });
});
