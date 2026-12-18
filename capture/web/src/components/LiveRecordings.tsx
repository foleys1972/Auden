import { Anchor, Badge, Card, Group, Switch, Table, Text, Title, Tooltip } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconPlayerRecordFilled, IconPlayerStopFilled } from '@tabler/icons-react';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { duration } from '../format';

export interface LiveCall {
  id: string;
  kind: 'siprec' | 'cisco' | 'vrcommand';
  startTime: string | null;
  trader: { id: number; name: string; left: boolean } | null;
  localParty: string | null;
  remoteParty: string | null;
  streams: number;
  logger: string;
  router: string | null;
  source: string | null;
  integrationId?: number | null;
}

const BURST = 4; // more changes than this in one poll → one summary toast instead of many
const POLL_MS = 2000;
const TOAST_KEY = 'live-toasts';

const who = (c: LiveCall) => c.trader?.name || c.localParty || 'Unknown party';
const other = (c: LiveCall) => c.remoteParty || 'unknown';
const kindLabel = (c: LiveCall) => (c.kind === 'cisco' ? 'Cisco BiB' : c.kind === 'vrcommand' ? 'IPTrade API' : 'SIPREC');
const elapsed = (c: LiveCall, now: number) => (c.startTime ? Math.max(0, now - new Date(c.startTime).getTime()) : 0);

function readToastSetting() {
  try { return localStorage.getItem(TOAST_KEY) !== 'off'; } catch { return true; }
}

/**
 * Dashboard live view: calls being recorded right now, with a toast when a recording starts or ends.
 * Data comes from the loggers' heartbeats (sent immediately when a call starts or ends), polled every 2 s.
 */
export function LiveRecordings() {
  const [toasts, setToasts] = useState(readToastSetting);
  const [now, setNow] = useState(Date.now());
  const known = useRef<Map<string, LiveCall> | null>(null);
  const toastsRef = useRef(toasts);
  toastsRef.current = toasts;

  const { data, error } = useQuery({
    queryKey: ['live-calls'],
    queryFn: () => api.get<{ calls: LiveCall[]; at: string }>('/api/live-calls'),
    refetchInterval: POLL_MS,
    refetchIntervalInBackground: false,
  });

  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);

  // compare with the previous poll: new ids started, missing ids ended (no toasts for what was already live on page load)
  useEffect(() => {
    if (!data) return;
    const current = new Map(data.calls.map((c) => [c.id, c]));
    const prev = known.current;
    known.current = current;
    if (!prev || !toastsRef.current) return;
    const started = data.calls.filter((c) => !prev.has(c.id));
    const ended = [...prev.values()].filter((c) => !current.has(c.id));
    const t = Date.now();

    if (started.length > BURST) {
      notifications.show({ color: 'red', icon: <IconPlayerRecordFilled size={16} />, title: `${started.length} recordings started`, message: `${data.calls.length} calls are being recorded now` });
    } else {
      for (const c of started) {
        notifications.show({
          id: `start-${c.id}`, color: 'red', icon: <IconPlayerRecordFilled size={16} />, autoClose: 5000,
          title: 'Recording started',
          message: `${who(c)} ↔ ${other(c)} · ${kindLabel(c)} · ${c.logger}`,
        });
      }
    }
    if (ended.length > BURST) {
      notifications.show({ color: 'gray', icon: <IconPlayerStopFilled size={16} />, title: `${ended.length} recordings ended`, message: 'They appear in Search & replay as they are archived' });
    } else {
      for (const c of ended) {
        notifications.show({
          id: `end-${c.id}`, color: 'gray', icon: <IconPlayerStopFilled size={16} />, autoClose: 5000,
          title: `Recording ended · ${duration(elapsed(c, t))}`,
          message: <>{who(c)} ↔ {other(c)} · <Anchor component={Link} to="/recordings?last=5m" size="sm">find it</Anchor></>,
        });
      }
    }
  }, [data]);

  const setToastPref = (on: boolean) => {
    setToasts(on);
    try { localStorage.setItem(TOAST_KEY, on ? 'on' : 'off'); } catch { /* private mode */ }
  };

  const calls = data?.calls || [];
  const shown = calls.slice(0, 15);
  return (
    <Card withBorder mt="md">
      <Group justify="space-between" mb="sm">
        <Group gap="xs">
          <Title order={5}>Recording now</Title>
          <Badge color={calls.length ? 'red' : 'gray'} variant={calls.length ? 'filled' : 'light'} leftSection={calls.length ? <span className="live-dot" aria-hidden /> : null}
            aria-live="polite">{calls.length} live</Badge>
        </Group>
        <Switch size="xs" label="Pop-up alerts" checked={toasts} onChange={(e) => setToastPref(e.currentTarget.checked)} />
      </Group>
      {error ? <Text size="sm" c="red">Live view unavailable: {(error as Error).message}</Text>
        : calls.length === 0 ? <Text size="sm" c="dimmed">No calls are being recorded right now.</Text> : (
          <Table.ScrollContainer minWidth={600}>
            <Table verticalSpacing={4}>
              <Table.Thead>
                <Table.Tr><Table.Th>Recorded party</Table.Th><Table.Th>Other party</Table.Th><Table.Th>Type</Table.Th><Table.Th>Logger</Table.Th><Table.Th ta="right">Duration</Table.Th></Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {shown.map((c) => (
                  <Table.Tr key={c.id}>
                    <Table.Td>
                      {c.trader ? <Anchor component={Link} to={`/organisation/traders/${c.trader.id}`} size="sm">{c.trader.name}</Anchor> : <Text size="sm">{c.localParty || '—'}</Text>}
                      {c.trader && c.localParty && <Text size="xs" c="dimmed">{c.localParty}</Text>}
                    </Table.Td>
                    <Table.Td><Text size="sm">{c.remoteParty || '—'}</Text></Table.Td>
                    <Table.Td><Badge size="xs" variant="light" color={c.kind === 'cisco' ? 'blue' : 'grape'}>{kindLabel(c)}</Badge></Table.Td>
                    <Table.Td><Tooltip label={c.source || 'unknown source'}><Text size="sm">{c.logger}</Text></Tooltip></Table.Td>
                    <Table.Td ta="right"><Text size="sm" className="mono">{duration(elapsed(c, now))}</Text></Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
            {calls.length > shown.length && <Text size="xs" c="dimmed" mt={4}>and {calls.length - shown.length} more</Text>}
          </Table.ScrollContainer>
        )}
    </Card>
  );
}
