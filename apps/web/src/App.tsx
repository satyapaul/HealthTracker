import { Navigate, Route, Routes } from 'react-router-dom';
import { PatientShell } from './ui';
import { RequireAuth, homePathForRole } from './auth/RequireAuth';
import { useSession } from './auth/useSession';
import { SplashPage } from './pages/auth/SplashPage';
import { WelcomePage } from './pages/auth/WelcomePage';
import { HomePage } from './pages/patient/HomePage';
import { SubmitFollowUpPage } from './pages/patient/SubmitFollowUpPage';
import { FollowUpHistoryPage } from './pages/patient/FollowUpHistoryPage';
import { ResponseDetailPage } from './pages/patient/ResponseDetailPage';
import { DoctorDashboardPage } from './pages/doctor/DoctorDashboardPage';
import { UploadReportPage } from './pages/patient/UploadReportPage';
import { ChatPage } from './pages/patient/ChatPage';
import { CareTeamPage } from './pages/patient/CareTeamPage';
import { ProfilePage } from './pages/patient/ProfilePage';
import { FindDoctorPage } from './pages/patient/FindDoctorPage';
import { ApplicationStatusPage } from './pages/patient/ApplicationStatusPage';
import { DoctorApplicationPage } from './pages/doctor/DoctorApplicationPage';
import { ReviewQueuePage } from './pages/admin/ReviewQueuePage';
import { PostOpOrdersPage } from './pages/doctor/PostOpOrdersPage';
import { DoctorChatPage } from './pages/doctor/DoctorChatPage';
import { AdminLayout } from './pages/admin/AdminLayout';
import { OnboardPatientPage } from './pages/admin/OnboardPatientPage';
import { DoctorAccountsPage } from './pages/admin/DoctorAccountsPage';
import { HospitalRegistryPage } from './pages/admin/HospitalRegistryPage';

/**
 * App routes, grouped by portal:
 *   /splash             public welcome splash (Get Started)
 *   /welcome            public auth (OAuth + SMS OTP)
 *   /app/*              patient portal (bottom-tab shell)
 *   /doctor, /admin     doctor + admin portals
 *
 * Role-aware guards (RequireAuth) gate each group; the API + RLS remain the
 * real authorization boundary.
 */
export function App() {
  return (
    <Routes>
      <Route path="/" element={<RootRedirect />} />
      <Route path="/splash" element={<SplashPage />} />
      <Route path="/welcome" element={<WelcomePage />} />

      {/* Sign-up application (pending review / rejected) */}
      <Route
        path="/application"
        element={
          <RequireAuth roles={['patient', 'doctor']} allowPending>
            <ApplicationRoute />
          </RequireAuth>
        }
      />
      {/* Patient full-screen flows (outside the tab shell) */}
      <Route
        path="/app/submit"
        element={
          <RequireAuth roles={['patient', 'caregiver']}>
            <SubmitFollowUpPage />
          </RequireAuth>
        }
      />
      <Route
        path="/app/rows/:rowId/response"
        element={
          <RequireAuth roles={['patient', 'caregiver']}>
            <ResponseDetailPage />
          </RequireAuth>
        }
      />

      <Route
        path="/app/rows/:rowId/upload"
        element={
          <RequireAuth roles={['patient', 'caregiver']}>
            <UploadReportPage />
          </RequireAuth>
        }
      />
      {/* Patient portal (tab shell) */}
      <Route
        path="/app/*"
        element={
          <RequireAuth roles={['patient', 'caregiver']}>
            <PatientRoutes />
          </RequireAuth>
        }
      />

      {/* Doctor portal */}
      <Route
        path="/doctor/patients/:patientId/rows/:rowId"
        element={
          <RequireAuth roles={['doctor']}>
            <PostOpOrdersPage />
          </RequireAuth>
        }
      />
      <Route
        path="/doctor/chat"
        element={
          <RequireAuth roles={['doctor']}>
            <DoctorChatPage />
          </RequireAuth>
        }
      />
      <Route
        path="/doctor/*"
        element={
          <RequireAuth roles={['doctor']}>
            <DoctorDashboardPage />
          </RequireAuth>
        }
      />

      {/* Admin portal */}
      <Route
        path="/admin"
        element={
          <RequireAuth roles={['admin']}>
            <AdminLayout />
          </RequireAuth>
        }
      >
        <Route path="review" element={<ReviewQueuePage />} />
        <Route path="onboard" element={<OnboardPatientPage />} />
        <Route path="doctors" element={<DoctorAccountsPage />} />
        <Route path="hospitals" element={<HospitalRegistryPage />} />
        <Route path="*" element={<Navigate to="/admin/onboard" replace />} />
        <Route index element={<Navigate to="/admin/onboard" replace />} />
      </Route>
      <Route path="*" element={<RootRedirect />} />
    </Routes>
  );
}

/** Send signed-in users to their portal; everyone else to the splash. */
function RootRedirect() {
  const session = useSession();
  return (
    <Navigate
      to={session ? homePathForRole(session.role, session.accountStatus) : '/splash'}
      replace
    />
  );
}

/** Active users go on to their portal; pending or rejected ones see their application. */
function ApplicationRoute() {
  const session = useSession();
  if (!session?.accountStatus) {
    return <Navigate to={session ? homePathForRole(session.role) : '/welcome'} replace />;
  }
  return session.role === 'doctor' ? <DoctorApplicationPage /> : <ApplicationStatusPage />;
}

/** Patient tab routes rendered inside the bottom-tab shell. */
function PatientRoutes() {
  return (
    <PatientShell>
      <Routes>
        <Route path="home" element={<HomePage />} />
        <Route path="chart" element={<FollowUpHistoryPage />} />
        <Route path="chat" element={<ChatPage />} />
        <Route path="care-team" element={<CareTeamPage />} />
        <Route path="find-doctor" element={<FindDoctorPage />} />
        <Route path="profile" element={<ProfilePage />} />
        <Route path="*" element={<Navigate to="/app/home" replace />} />
      </Routes>
    </PatientShell>
  );
}
