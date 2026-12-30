import { describe, expect, it, vi, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { NotificationBell, notificationRoute } from './NotificationBell';

afterEach(() => vi.restoreAllMocks());

describe('NotificationBell', () => {
  it('shows the unread count, lists items and marks one read', async () => {
    const fetchMock = vi.fn((_url: string, init?: RequestInit) =>
      Promise.resolve({
        ok: true,
        status: 200,
        text: () =>
          Promise.resolve(
            JSON.stringify({
              success: true,
              error: null,
              data:
                init?.method === 'PATCH'
                  ? {}
                  : {
                      unreadCount: 1,
                      notifications: [
                        {
                          id: 'n1',
                          eventType: 'DOCTOR_RESPONDED',
                          payload: { rowId: 'r1' },
                          readAt: null,
                          createdAt: '2026-01-01T00:00:00Z',
                        },
                      ],
                    },
            })
          ),
      } as unknown as Response)
    );
    vi.stubGlobal('fetch', fetchMock);
    render(
      <MemoryRouter>
        <NotificationBell />
      </MemoryRouter>
    );
    expect(await screen.findByTestId('bell-badge')).toHaveTextContent('1');
    await userEvent.click(screen.getByRole('button', { name: /Notifications, 1 unread/ }));
    await userEvent.click(await screen.findByText(/doctor responded/i));
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(
          ([u, i]) =>
            String(u).endsWith('/notifications/n1/read') && (i as RequestInit)?.method === 'PATCH'
        )
      ).toBe(true)
    );
  });

  it('routes events to in-app pages by opaque ids', () => {
    const base = {
      id: 'n',
      payload: { rowId: 'r9', patientId: 'p9' },
      readAt: null,
      createdAt: 'x',
    };
    expect(notificationRoute({ ...base, eventType: 'DOCTOR_RESPONDED' }, 'patient')).toBe(
      '/app/rows/r9/response'
    );
    expect(notificationRoute({ ...base, eventType: 'FOLLOWUP_SUBMITTED' }, 'doctor')).toBe(
      '/doctor/patients/p9/rows/r9'
    );
    expect(notificationRoute({ ...base, eventType: 'ChatMessageReceived' }, 'doctor')).toBe(
      '/doctor/chat'
    );
  });
});
