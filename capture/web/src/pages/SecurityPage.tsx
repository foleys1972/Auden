import { Alert, Anchor, Badge, Button, Center, Code, CopyButton, Group, List, Paper, PasswordInput, SimpleGrid, Stack, Text, TextInput, Title } from '@mantine/core';
import { useState } from 'react';
import { api } from '../api';
import { useAuth } from '../auth';
import { notifyOk } from '../components/common';

type Step = 'idle' | 'key' | 'codes';

/** Two-step sign-in for the signed-in user: set it up with an authenticator app, or turn it off. */
export function SecurityPage({ forced = false }: { forced?: boolean }) {
  const { session, refresh, logout } = useAuth();
  const enabled = !!session?.user.mfaEnabled;
  const [step, setStep] = useState<Step>('idle');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [setup, setSetup] = useState<{ secret: string; uri: string } | null>(null);
  const [recovery, setRecovery] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try { await fn(); } catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  };
  const start = (e: React.FormEvent) => {
    e.preventDefault();
    run(async () => {
      setSetup(await api.post<{ secret: string; uri: string }>('/api/auth/mfa/setup', { password }));
      setPassword('');
      setStep('key');
    });
  };
  const confirm = (e: React.FormEvent) => {
    e.preventDefault();
    run(async () => {
      const out = await api.post<{ recoveryCodes: string[] }>('/api/auth/mfa/enable', { code });
      setRecovery(out.recoveryCodes);
      setCode('');
      setSetup(null);
      setStep('codes');
    });
  };
  const turnOff = (e: React.FormEvent) => {
    e.preventDefault();
    run(async () => {
      await api.post('/api/auth/mfa/disable', { password, code });
      setPassword('');
      setCode('');
      notifyOk('Two-step sign-in turned off');
      await refresh();
    });
  };
  const codeInput = (
    <TextInput label="Code from the app" description="Six digits" value={code} onChange={(e) => setCode(e.currentTarget.value)}
      inputMode="numeric" autoComplete="one-time-code" maxLength={7} required />
  );
  // the key in groups of four, as authenticator apps show it
  const grouped = setup ? setup.secret.replace(/(.{4})/g, '$1 ').trim() : '';

  return (
    <Center mih={forced ? '100%' : undefined} p="md">
      <Paper withBorder shadow="sm" p="xl" w={520} maw="100%">
        <Stack>
          <div>
            <Group gap="xs">
              <Title order={3}>Two-step sign-in</Title>
              <Badge color={enabled || step === 'codes' ? 'green' : 'gray'}>{enabled || step === 'codes' ? 'On' : 'Off'}</Badge>
            </Group>
            <Text c="dimmed" size="sm">
              {forced && step !== 'codes'
                ? 'Your firm requires a code from an authenticator app at every sign-in. Set it up to continue.'
                : 'After your password you enter a code from an authenticator app on your phone.'}
            </Text>
          </div>
          {error && <Alert color="red">{error}</Alert>}

          {step === 'codes' && (
            <>
              <Alert color="green" title="Two-step sign-in is on">
                Keep these recovery codes somewhere safe. Each one signs you in once if you lose your phone. They are not shown again.
              </Alert>
              <SimpleGrid cols={2} spacing="xs">{recovery.map((c) => <Code key={c} fz="sm">{c}</Code>)}</SimpleGrid>
              <Group>
                <CopyButton value={recovery.join('\n')}>{({ copied, copy }) => <Button variant="default" onClick={copy}>{copied ? 'Copied' : 'Copy codes'}</Button>}</CopyButton>
                <Button onClick={() => { setStep('idle'); setRecovery([]); refresh(); }}>I have saved them</Button>
              </Group>
            </>
          )}

          {step === 'idle' && !enabled && (
            <form onSubmit={start}>
              <Stack>
                <PasswordInput label="Your password" description="To confirm it is you" value={password} onChange={(e) => setPassword(e.currentTarget.value)} autoComplete="current-password" required />
                <Button type="submit" loading={busy}>Set up</Button>
              </Stack>
            </form>
          )}

          {step === 'key' && setup && (
            <form onSubmit={confirm}>
              <Stack>
                <List type="ordered" size="sm" spacing="xs">
                  <List.Item>Open an authenticator app (Microsoft Authenticator, Google Authenticator or similar) and add an account.</List.Item>
                  <List.Item>Choose to enter a setup key, then type this key. On this phone, <Anchor href={setup.uri}>open the app</Anchor> instead.</List.Item>
                </List>
                <Group gap="xs">
                  <Code fz="md">{grouped}</Code>
                  <CopyButton value={setup.secret}>{({ copied, copy }) => <Button size="compact-sm" variant="default" onClick={copy}>{copied ? 'Copied' : 'Copy'}</Button>}</CopyButton>
                </Group>
                <Text size="sm">Account name: <b>{session?.user.username}</b>. Type of key: time based.</Text>
                {codeInput}
                <Group>
                  <Button type="submit" loading={busy}>Turn on</Button>
                  <Button variant="default" onClick={() => { setStep('idle'); setSetup(null); setCode(''); }}>Cancel</Button>
                </Group>
              </Stack>
            </form>
          )}

          {step === 'idle' && enabled && (
            <form onSubmit={turnOff}>
              <Stack>
                <Text size="sm">To move to a new phone, turn it off here and set it up again. If you have lost your phone, ask an administrator to reset it.</Text>
                <PasswordInput label="Your password" value={password} onChange={(e) => setPassword(e.currentTarget.value)} autoComplete="current-password" required />
                {codeInput}
                <Button type="submit" color="red" variant="light" loading={busy}>Turn off</Button>
              </Stack>
            </form>
          )}

          {forced && step !== 'codes' && <Button variant="subtle" color="gray" onClick={() => logout()}>Sign out</Button>}
        </Stack>
      </Paper>
    </Center>
  );
}
