import { Center, Loader } from '@mantine/core';
import { lazy, Suspense } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import type { ComponentType, ReactNode } from 'react';
import { Loading } from './components/common';
import { useAuth } from './auth';
import { AppLayout } from './components/AppLayout';
import { LoginPage } from './pages/LoginPage';
import { ChangePasswordPage } from './pages/ChangePasswordPage';
import { SecurityPage } from './pages/SecurityPage';
import { DashboardPage } from './pages/DashboardPage';
import { NoAccess } from './components/common';

/**
 * A page whose code loads when it is first opened. After the console is updated, an open tab may ask for a file
 * from the previous build: then the page reloads once to pick up the new build.
 */
function page<K extends string>(load: () => Promise<Record<K, ComponentType>>, name: K) {
  return lazy(() => load().then((m) => { sessionStorage.removeItem('rc-chunk-reload'); return { default: m[name] }; }).catch((err) => {
    if (!sessionStorage.getItem('rc-chunk-reload')) { sessionStorage.setItem('rc-chunk-reload', '1'); window.location.reload(); return new Promise<never>(() => {}); }
    throw err;
  }));
}

const SearchPage = page(() => import('./pages/SearchPage'), 'SearchPage');
const LiveViewPage = page(() => import('./pages/LiveViewPage'), 'LiveViewPage');
const TranscriptionPage = page(() => import('./pages/TranscriptionPage'), 'TranscriptionPage');
const RecordingPage = page(() => import('./pages/RecordingPage'), 'RecordingPage');
const OrgPage = page(() => import('./pages/OrgPage'), 'OrgPage');
const HoldsPage = page(() => import('./pages/HoldsPage'), 'HoldsPage');
const HoldDetailPage = page(() => import('./pages/HoldDetailPage'), 'HoldDetailPage');
const ExportsPage = page(() => import('./pages/ExportsPage'), 'ExportsPage');
const ArchivePage = page(() => import('./pages/ArchivePage'), 'ArchivePage');
const AuditPage = page(() => import('./pages/AuditPage'), 'AuditPage');
const SettingsPage = page(() => import('./pages/SettingsPage'), 'SettingsPage');
const UsersPage = page(() => import('./pages/UsersPage'), 'UsersPage');
const IntegrationsPage = page(() => import('./pages/IntegrationsPage'), 'IntegrationsPage');
const IntegrationDetailPage = page(() => import('./pages/IntegrationDetailPage'), 'IntegrationDetailPage');
const TraderPage = page(() => import('./pages/TraderPage'), 'TraderPage');
const CompletenessPage = page(() => import('./pages/CompletenessPage'), 'CompletenessPage');
const LastRecordedPage = page(() => import('./pages/LastRecordedPage'), 'LastRecordedPage');
const TopologyPage = page(() => import('./pages/TopologyPage'), 'TopologyPage');
const HealthPage = page(() => import('./pages/HealthPage'), 'HealthPage');

function Guard({ perm, children }: { perm: string | string[]; children: ReactNode }) {
  const { can } = useAuth();
  return (Array.isArray(perm) ? perm.some(can) : can(perm)) ? <>{children}</> : <NoAccess />;
}

export function App() {
  const { session, loading, zoneKey } = useAuth();
  if (loading) return <Center h="100%"><Loader /></Center>;
  if (!session) return <LoginPage />;
  if (session.user.mustChangePassword) return <ChangePasswordPage forced />;
  if (session.user.mfaRequired) return <SecurityPage forced />;

  return (
    <AppLayout key={zoneKey}>
      {/* each page's code loads when it is first opened */}
      <Suspense fallback={<Loading />}>
      <Routes>
        <Route path="/" element={<DashboardPage />} />
        <Route path="/recordings" element={<Guard perm="recordings.search"><SearchPage /></Guard>} />
        <Route path="/live" element={<Guard perm="recordings.live"><LiveViewPage /></Guard>} />
        <Route path="/transcription" element={<Guard perm={['recordings.search', 'monitoring.view']}><TranscriptionPage /></Guard>} />
        <Route path="/recordings/:id" element={<Guard perm="recordings.search"><RecordingPage /></Guard>} />
        <Route path="/organisation" element={<Guard perm="org.view"><OrgPage /></Guard>} />
        <Route path="/organisation/traders/:id" element={<Guard perm={['org.view', 'integrations.manage']}><TraderPage /></Guard>} />
        <Route path="/holds" element={<Guard perm="holds.view"><HoldsPage /></Guard>} />
        <Route path="/holds/:id" element={<Guard perm="holds.view"><HoldDetailPage /></Guard>} />
        <Route path="/exports" element={<Guard perm={['exports.view', 'exports.create', 'exports.approve']}><ExportsPage /></Guard>} />
        <Route path="/archive" element={<Guard perm="archive.view"><ArchivePage /></Guard>} />
        <Route path="/completeness" element={<Guard perm="archive.view"><CompletenessPage /></Guard>} />
        <Route path="/reports/last-recorded" element={<Guard perm="recordings.search"><LastRecordedPage /></Guard>} />
        <Route path="/audit" element={<Guard perm="audit.view"><AuditPage /></Guard>} />
        <Route path="/settings" element={<Guard perm="settings.view"><SettingsPage /></Guard>} />
        <Route path="/topology" element={<Guard perm="integrations.manage"><TopologyPage /></Guard>} />
        <Route path="/health" element={<Guard perm="monitoring.view"><HealthPage /></Guard>} />
        <Route path="/integrations" element={<Guard perm="integrations.manage"><IntegrationsPage /></Guard>} />
        <Route path="/integrations/:id" element={<Guard perm="integrations.manage"><IntegrationDetailPage /></Guard>} />
        <Route path="/users" element={<Guard perm="users.manage"><UsersPage /></Guard>} />
        <Route path="/account/password" element={<ChangePasswordPage />} />
        <Route path="/account/security" element={<SecurityPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
      </Suspense>
    </AppLayout>
  );
}
