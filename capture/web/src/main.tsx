import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { MantineProvider, createTheme } from '@mantine/core';
import { Notifications } from '@mantine/notifications';
import { ModalsProvider } from '@mantine/modals';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import '@mantine/core/styles.css';
import '@mantine/dates/styles.css';
import '@mantine/notifications/styles.css';
import './app.css';
import { AuthProvider } from './auth';
import { App } from './App';
import { ErrorBoundary } from './components/ErrorBoundary';

// Arriving from Auden Oversight's header link (?theme=dark|light): keep the same theme here, then tidy the address.
// Mantine keeps the choice in localStorage under this key; it is read when MantineProvider mounts below.
(() => {
  const url = new URL(window.location.href);
  const t = url.searchParams.get('theme');
  if (t !== 'dark' && t !== 'light') return;
  try { localStorage.setItem('mantine-color-scheme-value', t); } catch { /* storage blocked: theme just follows the system */ }
  url.searchParams.delete('theme');
  window.history.replaceState(null, '', url.pathname + url.search + url.hash);
})();

const theme = createTheme({
  primaryColor: 'indigo',
  defaultRadius: 'sm',
  fontFamily: 'Inter, Segoe UI, system-ui, sans-serif',
  headings: { fontWeight: '600' },
  components: {
    Table: { defaultProps: { verticalSpacing: 6, highlightOnHover: true } },
  },
});

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: (n, err: any) => n < 1 && !(err && err.status < 500), refetchOnWindowFocus: false } },
});

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <MantineProvider theme={theme} defaultColorScheme="auto">
      <QueryClientProvider client={queryClient}>
        <ModalsProvider>
          <BrowserRouter>
            {/* inside the router: toasts may contain links */}
            <Notifications position="top-right" />
            <ErrorBoundary>
              <AuthProvider>
                <App />
              </AuthProvider>
            </ErrorBoundary>
          </BrowserRouter>
        </ModalsProvider>
      </QueryClientProvider>
    </MantineProvider>
  </React.StrictMode>,
);
