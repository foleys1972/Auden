import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { Button, Group, Modal, Text } from '@mantine/core';
import { useQueryClient } from '@tanstack/react-query';
import { api, onApiError, ApiError } from './api';
import type { Session } from './types';
import { setDisplayZone } from './format';

type TimeMode = 'site' | 'utc';

interface AuthState {
  session: Session | null;
  loading: boolean;
  login: (username: string, password: string, code?: string) => Promise<void>;
  logout: () => Promise<void>;
  refresh: () => Promise<void>;
  can: (perm: string) => boolean;
  timeMode: TimeMode;
  setTimeMode: (m: TimeMode) => void;
  /** changes whenever the display time zone changes — use as a React key to re-render dates */
  zoneKey: string;
}

const Ctx = createContext<AuthState | null>(null);
const WARN_MS = 5 * 60 * 1000;

function readTimeMode(): TimeMode {
  try { return localStorage.getItem('rc-time-mode') === 'utc' ? 'utc' : 'site'; } catch { return 'site'; }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);
  const [timeMode, setTimeModeState] = useState<TimeMode>(readTimeMode);
  const [warn, setWarn] = useState(false);
  const [now, setNow] = useState(Date.now());
  const qc = useQueryClient();

  const zone = timeMode === 'utc' || !session ? 'UTC' : session.site.timezone || 'UTC';
  setDisplayZone(zone);

  const refresh = useCallback(async () => {
    try { setSession(await api.get<Session>('/api/auth/me')); } catch { setSession(null); }
    setLoading(false);
  }, []);

  useEffect(() => { refresh(); }, [refresh]);

  // an expired session anywhere sends the user back to sign-in; a forced password change re-reads the session
  useEffect(() => onApiError((err: ApiError) => {
    if (err.status === 401) { setSession(null); qc.clear(); }
    if (err.code === 'PASSWORD_CHANGE_REQUIRED' || err.code === 'MFA_SETUP_REQUIRED') refresh();
  }), [qc, refresh]);

  // warn 5 minutes before the session expires; sign out when it does
  useEffect(() => {
    setWarn(false);
    if (!session) return undefined;
    const left = session.expiresAt - Date.now();
    const warnTimer = setTimeout(() => setWarn(true), Math.max(0, left - WARN_MS));
    const endTimer = setTimeout(() => { setSession(null); qc.clear(); }, Math.max(0, left));
    return () => { clearTimeout(warnTimer); clearTimeout(endTimer); };
  }, [session, qc]);

  useEffect(() => {
    if (!warn) return undefined;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [warn]);

  const login = async (username: string, password: string, code?: string) => {
    setSession(await api.post<Session>('/api/auth/login', { username, password, ...(code ? { code } : {}) }));
  };
  const logout = async () => {
    try { await api.post('/api/auth/logout'); } finally { setSession(null); qc.clear(); }
  };
  const extend = async () => {
    try { setSession(await api.post<Session>('/api/auth/refresh')); } catch { /* 401 handler signs out */ }
  };
  const can = (perm: string) => !!session && session.permissions.includes(perm);
  const setTimeMode = (m: TimeMode) => {
    try { localStorage.setItem('rc-time-mode', m); } catch { /* storage unavailable */ }
    setTimeModeState(m);
  };

  const secondsLeft = session ? Math.max(0, Math.round((session.expiresAt - now) / 1000)) : 0;

  return (
    <Ctx.Provider value={{ session, loading, login, logout, refresh, can, timeMode, setTimeMode, zoneKey: zone }}>
      {children}
      <Modal opened={warn && !!session} onClose={extend} title="Your session is about to expire" closeOnClickOutside={false}>
        <Text size="sm">You will be signed out in {Math.floor(secondsLeft / 60)}:{String(secondsLeft % 60).padStart(2, '0')}. Anything not saved will be lost.</Text>
        <Group justify="flex-end" mt="md">
          <Button variant="default" onClick={logout}>Sign out</Button>
          <Button onClick={extend} data-autofocus>Stay signed in</Button>
        </Group>
      </Modal>
    </Ctx.Provider>
  );
}

export function useAuth() {
  const v = useContext(Ctx);
  if (!v) throw new Error('useAuth outside AuthProvider');
  return v;
}
