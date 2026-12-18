import { Alert, Button, Center, Paper, PasswordInput, Stack, Text, TextInput, Title } from '@mantine/core';
import { useState } from 'react';
import { ApiError } from '../api';
import { useAuth } from '../auth';

export function LoginPage() {
  const { login } = useAuth();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  // set once the password was accepted and the account has two-step sign-in
  const [needCode, setNeedCode] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await login(username, password, needCode ? code : undefined);
    } catch (err) {
      const asked = err instanceof ApiError && err.code === 'MFA_REQUIRED';
      // the first time, the request for a code is the next step, not an error
      setError(asked && !needCode ? null : (err as Error).message);
      if (asked) { setNeedCode(true); setCode(''); } else { setNeedCode(false); setCode(''); }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Center mih="100%" p="md">
      <Paper withBorder shadow="sm" p="xl" w={380} maw="100%">
        <form onSubmit={submit}>
          <Stack>
            <div>
              <img src="/auden-icon.svg" alt="" width={40} height={40} />
              <Title order={3} mt="sm">Auden Capture</Title>
              <Text c="dimmed" size="sm">Sign in to search and replay recordings</Text>
            </div>
            {error && <Alert color="red">{error}</Alert>}
            <TextInput label="Username" value={username} onChange={(e) => setUsername(e.currentTarget.value)} autoFocus autoComplete="username" required disabled={needCode} />
            <PasswordInput label="Password" value={password} onChange={(e) => setPassword(e.currentTarget.value)} autoComplete="current-password" required disabled={needCode} />
            {needCode && (
              <TextInput label="Code from your authenticator app" description="Six digits, or one of your recovery codes" value={code}
                onChange={(e) => setCode(e.currentTarget.value)} autoFocus autoComplete="one-time-code" required />
            )}
            <Button type="submit" loading={busy} fullWidth>{needCode ? 'Verify' : 'Sign in'}</Button>
            {needCode && <Button variant="subtle" color="gray" onClick={() => { setNeedCode(false); setCode(''); setError(null); }}>Use a different account</Button>}
            <Text size="xs" c="dimmed">All access is recorded in the audit log.</Text>
          </Stack>
        </form>
      </Paper>
    </Center>
  );
}
