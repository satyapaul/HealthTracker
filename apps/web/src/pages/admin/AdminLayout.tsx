import { NavLink, Outlet, useNavigate } from 'react-router-dom';
import { Button } from '../../ui';
import { branding } from '../../config/branding';
import { authApi } from '../../api/endpoints';
import { clearSession } from '../../api/session';

const LINKS = [
  { to: '/admin/review', label: 'Review Queue' },
  { to: '/admin/onboard', label: 'Onboard Patient' },
  { to: '/admin/doctors', label: 'Doctor Accounts' },
  { to: '/admin/hospitals', label: 'Hospital Registry' },
];

/** Admin console frame: top bar with navigation and sign out, page content below. */
export function AdminLayout() {
  const navigate = useNavigate();
  async function signOut() {
    try {
      await authApi.signOut();
    } catch {
      // Clear locally even if the server call fails.
    }
    clearSession();
    navigate('/welcome', { replace: true });
  }
  return (
    <div style={{ minHeight: '100vh', background: 'var(--color-bg)' }}>
      <header
        style={{
          background: 'var(--color-surface)',
          borderBottom: '1px solid var(--color-border)',
          padding: '12px 24px',
          display: 'flex',
          alignItems: 'center',
          gap: '20px',
          flexWrap: 'wrap',
        }}
      >
        <strong style={{ color: 'var(--color-primary)', fontSize: '20px' }}>
          {branding.appName} Admin
        </strong>
        <nav style={{ display: 'flex', gap: '8px', flex: 1 }} aria-label="Admin">
          {LINKS.map((l) => (
            <NavLink
              key={l.to}
              to={l.to}
              style={({ isActive }) => ({
                padding: '8px 14px',
                borderRadius: 'var(--radius-pill)',
                textDecoration: 'none',
                fontWeight: 600,
                color: isActive ? 'var(--color-primary)' : 'var(--color-text-muted)',
                background: isActive ? 'var(--color-surface-accent)' : 'transparent',
              })}
            >
              {l.label}
            </NavLink>
          ))}
        </nav>
        <Button variant="ghost" onClick={() => void signOut()}>
          Sign out
        </Button>
      </header>
      <main style={{ maxWidth: '900px', margin: '0 auto', padding: '24px 16px' }}>
        <Outlet />
      </main>
    </div>
  );
}
