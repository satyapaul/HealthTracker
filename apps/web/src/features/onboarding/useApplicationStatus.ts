import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { onboardingApi } from '../../api/endpoints';
import { ApiError } from '../../api/client';
import { getSession, setSession, sessionStatusOf } from '../../api/session';
import { homePathForRole } from '../../auth/RequireAuth';
import type { OnboardingStatus } from '../../api/types';

/**
 * Loads the signed-in user's application status and keeps the stored session
 * hint in sync. An approved user is moved on to their portal; the status text
 * and rejection reason are only held in component state, never persisted.
 */
export function useApplicationStatus() {
  const navigate = useNavigate();
  const [status, setStatus] = useState<OnboardingStatus | null>(null);
  const [error, setError] = useState<string | null>(null);

  const apply = useCallback(
    (s: OnboardingStatus) => {
      setStatus(s);
      const session = getSession();
      if (!session) return;
      const hint = sessionStatusOf(s.status);
      if (hint !== session.accountStatus) {
        setSession({ ...session, accountStatus: hint });
      }
      if (s.status === 'active') {
        navigate(homePathForRole(session.role), { replace: true });
      }
    },
    [navigate]
  );

  const refresh = useCallback(async () => {
    try {
      apply(await onboardingApi.status());
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not load your application status.');
    }
  }, [apply]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return { status, error, setError, refresh };
}
