import { describe, expect, it, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { ChatPage } from './ChatPage';
import { CareTeamPage } from './CareTeamPage';
import { ProfilePage } from './ProfilePage';
import { setSession } from '../../api/session';
import { stubApi } from '../../test/api-stub';

beforeEach(() => setSession({ token: 't', role: 'patient', patientId: 'p1' }));
afterEach(() => {
  setSession(null);
  vi.restoreAllMocks();
});

const wrap = (ui: JSX.Element) => render(<MemoryRouter>{ui}</MemoryRouter>);

describe('ChatPage', () => {
  it('shows the care-team thread and sends a message', async () => {
    const { calls } = stubApi((url, c) => {
      if (url === '/chat/threads/p1')
        return {
          threads: [{ id: 't1', patientId: 'p1', threadType: 'patient_care_team', createdAt: 'x' }],
        };
      if (url === '/chat/threads/t1/messages' && c.method === 'POST')
        return { messageId: 'm2', createdAt: 'x', released: true };
      if (url === '/chat/threads/t1/messages')
        return {
          messages: [
            {
              id: 'm1',
              threadId: 't1',
              senderUserId: 'd',
              senderRole: 'doctor',
              body: 'Hello there',
              urgencyFlag: 'routine_query',
              linkedFollowUpRowId: null,
              createdAt: '2026-01-01T00:00:00Z',
            },
          ],
        };
      return {};
    });
    wrap(<ChatPage />);
    expect(await screen.findByText('Hello there')).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Message'), 'Thanks');
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => {
      expect(
        calls.some((c) => c.method === 'POST' && JSON.stringify(c.body).includes('Thanks'))
      ).toBe(true);
    });
  });

  it('creates the care-team thread when the patient has a doctor but no thread', async () => {
    const { calls } = stubApi((url, c) => {
      if (url === '/chat/threads/p1/care-team' && c.method === 'POST')
        return {
          thread: { id: 't9', patientId: 'p1', threadType: 'patient_care_team', createdAt: 'x' },
        };
      if (url === '/chat/threads/p1') return { threads: [] };
      if (url === '/chat/threads/t9/messages') return { messages: [] };
      return {};
    });
    wrap(<ChatPage />);
    expect(await screen.findByLabelText('Message')).toBeInTheDocument();
    expect(calls.some((c) => c.url === '/chat/threads/p1/care-team' && c.method === 'POST')).toBe(
      true
    );
  });
  it('prompts to find a doctor when the patient has none (409)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string, init?: RequestInit) => {
        const isCreate = String(input).endsWith('/care-team') && init?.method === 'POST';
        const body = isCreate
          ? { success: false, data: null, error: { code: 'CONFLICT', message: 'no doctor' } }
          : { success: true, data: { threads: [] }, error: null };
        return Promise.resolve({
          ok: !isCreate,
          status: isCreate ? 409 : 200,
          text: () => Promise.resolve(JSON.stringify(body)),
        } as unknown as Response);
      })
    );
    wrap(<ChatPage />);
    expect(await screen.findByText(/Find your doctor to start/i)).toBeInTheDocument();
    expect(screen.queryByText(/starts after your first follow-up/i)).not.toBeInTheDocument();
  });
});
describe('CareTeamPage', () => {
  it('shows the doctor display name and hospital', async () => {
    stubApi(() => ({
      doctors: [
        {
          doctorId: 'd1',
          isPrimary: true,
          displayName: 'Dr Asha Rao',
          hospitalId: 'h1',
          hospitalName: 'City Hospital',
        },
      ],
    }));
    wrap(<CareTeamPage />);
    expect(await screen.findByText('Dr Asha Rao')).toBeInTheDocument();
    expect(screen.getByText('City Hospital')).toBeInTheDocument();
  });
  it('lists the primary doctor first', async () => {
    stubApi(() => ({
      doctors: [
        { doctorId: 'd1', isPrimary: true },
        { doctorId: 'd2', isPrimary: false },
      ],
    }));
    wrap(<CareTeamPage />);
    expect(await screen.findByText('Primary doctor')).toBeInTheDocument();
    expect(screen.getByText('Doctor 2')).toBeInTheDocument();
  });
});

describe('ProfilePage', () => {
  it('shows admin-managed fields read-only and saves contact fields', async () => {
    const { calls } = stubApi((url, c) => {
      const chart = {
        id: 'p1',
        name: 'Pat Doe',
        maxId: 'MAX-1',
        dateOfOperation: '2026-01-01',
        diagnosis: 'DCLD',
        contactEmail: 'a@b.c',
        phoneNumber: null,
        whatsappNumber: null,
        reminderOptOut: false,
      };
      if (c.method === 'PATCH') return { ...chart, contactEmail: 'new@b.c' };
      return chart;
    });
    wrap(<ProfilePage />);
    expect(await screen.findByText('Pat Doe')).toBeInTheDocument();
    const email = screen.getByLabelText('Email');
    await waitFor(() => expect(email).toHaveValue('a@b.c'));
    await userEvent.clear(email);
    await userEvent.type(email, 'new@b.c');
    await userEvent.click(screen.getByRole('button', { name: /Save changes/i }));
    expect(await screen.findByText('Profile saved.')).toBeInTheDocument();
    const patch = JSON.stringify(calls.find((c) => c.method === 'PATCH')!.body);
    expect(patch).toContain('new@b.c');
    expect(patch).not.toContain('"name"');
  });
});
