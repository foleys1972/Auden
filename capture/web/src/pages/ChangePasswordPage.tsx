import { Alert, Button, Center, Paper, PasswordInput, Stack, Text, Title } from '@mantine/core';
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../api';
import { useAuth } from '../auth';
import { notifyOk } from '../components/common';

export function ChangePasswordPage({ forced = false }: { forced?: boolean }) {
  const { refresh, logout } = useAuth();
  const nav = useNavigate();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (next !== confirm) { setError('The new passwords do not match'); return; }
    setBusy(true);
    setError(null);
    try {
      await api.post('/api/auth/change-password', { current, next });
      notifyOk('Password changed');
      await refresh();
      if (!forced) nav('/');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Center mih={forced ? '100%' : undefined} p="md">
      <Paper withBorder shadow="sm" p="xl" w={420} maw="100%">
        <form onSubmit={submit}>
          <Stack>
            <div>
              <Title order={3}>Change password</Title>
              {forced && <Text c="dimmed" size="sm">You must set a new password before continuing.</Text>}
            </div>
            {error && <Alert color="red">{error}</Alert>}
            <PasswordInput label="Current password" value={current} onChange={(e) => setCurrent(e.currentTarget.value)} autoComplete="current-password" required />
            <PasswordInput label="New password" description="At least 12 characters" value={next} onChange={(e) => setNext(e.currentTarget.value)} autoComplete="new-password" required />
            <PasswordInput label="Confirm new password" value={confirm} onChange={(e) => setConfirm(e.currentTarget.value)} autoComplete="new-password" required />
            <Button type="submit" loading={busy}>Change password</Button>
            {forced && <Button variant="subtle" color="gray" onClick={() => logout()}>Sign out</Button>}
          </Stack>
        </form>
      </Paper>
    </Center>
  );
}
