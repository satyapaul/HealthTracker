import { describe, expect, it, vi, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { PostOpOrdersPage } from './PostOpOrdersPage';
import { DoctorChatPage } from './DoctorChatPage';
import type { FollowUpRow } from '../../api/types';
import { stubApi as stub } from '../../test/api-stub';

function row(overrides: Partial<FollowUpRow> = {}): FollowUpRow {
  return {
    id: 'r1',
    patientId: 'p1',
    ppDate: '2026-06-01',
    status: 'pending',
    labValues: { hb: 12 },
    drugLevels: { tac_level: 7 },
    patientReportedDoses: { pred: '5' },
    doctorPrescribedDoses: null,
    weightKg: 54,
    notes: null,
    engagementHospitalId: 'h1',
    engagementHospitalName: 'H',
    submittedAt: null,
    reviewedAt: null,
    reviewedBy: null,
    createdAt: 'x',
    updatedAt: 'x',
    ...overrides,
  };
}

afterEach(() => vi.restoreAllMocks());

function renderOrders() {
  render(
    <MemoryRouter initialEntries={['/doctor/patients/p1/rows/r1']}>
      <Routes>
        <Route path="/doctor/patients/:patientId/rows/:rowId" element={<PostOpOrdersPage />} />
      </Routes>
    </MemoryRouter>
  );
}

describe('PostOpOrdersPage', () => {
  it('reviews a pending row with the edited doses', async () => {
    const { calls } = stub((url, c) => {
      if (url === '/followup/rows/r1/response' && c.method === 'PUT')
        return { responseId: 'x', status: 'reviewed' };
      if (url === '/followup/patients/p1/rows') return { rows: [row()] };
      return {};
    });
    renderOrders();
    const pred = await screen.findByLabelText(/Prednisolone/);
    await userEvent.clear(pred);
    await userEvent.type(pred, '7.5');
    await userEvent.type(screen.getByLabelText(/Additional tests/), 'CBC, LFT');
    await userEvent.click(screen.getByRole('button', { name: 'Send reply' }));
    expect(await screen.findByText('Reply sent to the patient.')).toBeInTheDocument();
    const body = calls.find((c) => c.url === '/followup/rows/r1/response' && c.method === 'PUT')!
      .body as { doctorPrescribedDoses: Record<string, string>; additionalTests: string[] };
    expect(body.doctorPrescribedDoses.pred).toBe('7.5');
    expect(body.additionalTests).toEqual(['CBC', 'LFT']);
  });

  it('amends the prescription of a reviewed row and lists dose history', async () => {
    const { calls } = stub((url, c) => {
      if (url === '/followup/rows/r1/prescription' && c.method === 'PUT') return {};
      if (url === '/followup/rows/r1/dose-changes')
        return {
          doseChanges: [
            {
              id: 'c1',
              followUpRowId: 'r1',
              fieldName: 'pred',
              oldValue: '5',
              newValue: '7.5',
              changedBy: 'd',
              changedAt: 'x',
              reason: 'high tac',
            },
          ],
        };
      if (url === '/followup/patients/p1/rows')
        return { rows: [row({ status: 'reviewed', doctorPrescribedDoses: { pred: '7.5' } })] };
      return {};
    });
    renderOrders();
    expect(await screen.findByText(/5 → 7.5/)).toBeInTheDocument();
    expect(screen.queryByLabelText(/Additional tests/)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Update prescription' }));
    await waitFor(() =>
      expect(
        calls.some((c) => c.url === '/followup/rows/r1/prescription' && c.method === 'PUT')
      ).toBe(true)
    );
  });
});

describe('DoctorChatPage', () => {
  it('loads the first patient thread', async () => {
    stub((url) => {
      if (url === '/patients')
        return {
          patients: [
            { patient: { id: 'p1', name: 'Pat' }, pendingSubmissionCount: 0, hasPending: false },
          ],
        };
      if (url === '/chat/threads/p1')
        return {
          threads: [{ id: 't1', patientId: 'p1', threadType: 'patient_care_team', createdAt: 'x' }],
        };
      if (url === '/chat/threads/t1/messages')
        return {
          messages: [
            {
              id: 'm1',
              threadId: 't1',
              senderUserId: 'u',
              senderRole: 'patient',
              body: 'Hi doc',
              urgencyFlag: 'routine_query',
              linkedFollowUpRowId: null,
              createdAt: '2026-01-01T00:00:00Z',
            },
          ],
        };
      return {};
    });
    render(
      <MemoryRouter>
        <DoctorChatPage />
      </MemoryRouter>
    );
    expect(await screen.findByText('Hi doc')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Patient chat' })).toBeInTheDocument();
  });
});
