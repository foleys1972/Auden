import { ActionIcon, Badge, Card, Group, Select, SimpleGrid, Stack, Table, Text, Tooltip } from '@mantine/core';
import { IconPlayerPlay } from '@tabler/icons-react';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { api, qs } from '../api';
import type { LiveCall } from '../components/LiveRecordings';
import { PlaybackPanel } from '../components/PlaybackPanel';
import { ErrorAlert, Loading, PageHeader } from '../components/common';
import { dateTime, duration } from '../format';

interface LiveIntegration {
  id: number;
  name: string;
  type: string;
}

interface LiveRecording {
  id: number;
  start_time: string;
  duration_ms: number | null;
  local_party: string | null;
  remote_party: string | null;
  counterparty: string | null;
  trader_name: string | null;
  org_unit_name: string;
  channel: string | null;
  status: string;
  logger_name: string | null;
  router_name: string | null;
  can: { replay: boolean };
}

const CALL_POLL_MS = 2000;
const RECORDING_POLL_MS = 5000;
const WINDOW_MS = 15 * 60_000;

const kindLabel = (c: LiveCall) => (c.kind === 'cisco' ? 'Cisco BiB' : c.kind === 'vrcommand' ? 'IPTrade API' : 'SIPREC');
const elapsed = (c: LiveCall, now: number) => (c.startTime ? Math.max(0, now - new Date(c.startTime).getTime()) : 0);

/**
 * Calls being captured on one integration, and voice archived since the integration was selected
 * (at least the last 15 minutes). Playback uses the same panel as search.
 */
export function LiveViewPage() {
  const [watch, setWatch] = useState<{ id: string; since: string } | null>(null);
  const [playId, setPlayId] = useState<number | null>(null);
  const [now, setNow] = useState(Date.now());

  const integrations = useQuery({
    queryKey: ['live-view', 'integrations'],
    queryFn: () => api.get<{ integrations: LiveIntegration[] }>('/api/live-view/integrations'),
  });

  useEffect(() => {
    if (!watch) return;
    api.post('/api/live-view/watch', { integrationId: Number(watch.id) }).catch(() => { /* listing still enforces access */ });
  }, [watch]);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  const calls = useQuery({
    queryKey: ['live-view', 'calls', watch?.id],
    enabled: !!watch,
    queryFn: () => api.get<{ calls: LiveCall[] }>(`/api/live-view/calls${qs({ integrationId: watch!.id })}`),
    refetchInterval: CALL_POLL_MS,
    refetchIntervalInBackground: false,
  });

  const recordings = useQuery({
    queryKey: ['live-view', 'recordings', watch?.id, watch?.since],
    enabled: !!watch,
    queryFn: () => api.get<{ rows: LiveRecording[] }>(`/api/live-view/recordings${qs({ integrationId: watch!.id, since: watch!.since })}`),
    refetchInterval: RECORDING_POLL_MS,
    refetchIntervalInBackground: false,
  });

  const pick = (id: string | null) => {
    setPlayId(null);
    setWatch(id ? { id, since: new Date(Date.now() - WINDOW_MS).toISOString() } : null);
  };

  const rows = recordings.data?.rows || [];
  const live = calls.data?.calls || [];
  const playPos = playId ? rows.findIndex((r) => r.id === playId) : -1;

  return (
    <>
      <PageHeader title="Live view" description="Calls being recorded on one integration, and voice archived in the last 15 minutes. Each call shows the router that placed it and the logger capturing it. Playback follows the same access as Search & replay." />
      {integrations.isLoading ? <Loading /> : (
        <Stack gap="md">
          <ErrorAlert error={integrations.error} />
          <Select
            label="Integration"
            placeholder={integrations.data?.integrations.length ? 'Select an integration' : 'No integrations in your access'}
            data={(integrations.data?.integrations || []).map((i) => ({ value: String(i.id), label: i.name }))}
            value={watch?.id ?? null}
            onChange={pick}
            searchable
            clearable
            disabled={!integrations.data?.integrations.length}
            maw={420}
          />
          {!integrations.data?.integrations.length ? (
            <Card withBorder>
              <Stack align="center" gap="xs" py="xl">
                <Text c="dimmed">No integrations are in your live view access.</Text>
              </Stack>
            </Card>
          ) : !watch ? (
            <Card withBorder>
              <Stack align="center" gap="xs" py="xl">
                <Text c="dimmed">Select an integration to see calls being recorded and new voice recordings.</Text>
              </Stack>
            </Card>
          ) : (
            <SimpleGrid cols={{ base: 1, lg: 2 }} spacing="md">
              <Card withBorder>
                <Group justify="space-between" mb="sm">
                  <Text fw={600}>In progress</Text>
                  <Badge color={live.length ? 'red' : 'gray'} variant={live.length ? 'filled' : 'light'}>{live.length} live</Badge>
                </Group>
                <Text size="xs" c="dimmed" mb="sm">These calls are still being captured, so there is no audio yet. Cloud voice appears under New recordings once it is archived.</Text>
                <ErrorAlert error={calls.error} />
                {calls.isLoading ? <Loading /> : live.length === 0 ? <Text size="sm" c="dimmed">No calls are being recorded on this integration right now.</Text> : (
                  <Table.ScrollContainer minWidth={480}>
                    <Table verticalSpacing={4}>
                      <Table.Thead>
                        <Table.Tr><Table.Th>Recorded party</Table.Th><Table.Th>Other party</Table.Th><Table.Th>Type</Table.Th><Table.Th>Router</Table.Th><Table.Th>Logger</Table.Th><Table.Th ta="right">Duration</Table.Th></Table.Tr>
                      </Table.Thead>
                      <Table.Tbody>
                        {live.map((c) => (
                          <Table.Tr key={c.id}>
                            <Table.Td>
                              <Text size="sm">{c.trader?.name || c.localParty || '—'}</Text>
                              {c.trader && c.localParty && <Text size="xs" c="dimmed">{c.localParty}</Text>}
                            </Table.Td>
                            <Table.Td><Text size="sm">{c.remoteParty || '—'}</Text></Table.Td>
                            <Table.Td><Badge size="xs" variant="light" color={c.kind === 'cisco' ? 'blue' : 'grape'}>{kindLabel(c)}</Badge></Table.Td>
                            <Table.Td><Text size="sm">{c.router || '—'}</Text></Table.Td>
                            <Table.Td><Text size="sm">{c.logger || '—'}</Text></Table.Td>
                            <Table.Td ta="right"><Text size="sm" className="mono">{duration(elapsed(c, now))}</Text></Table.Td>
                          </Table.Tr>
                        ))}
                      </Table.Tbody>
                    </Table>
                  </Table.ScrollContainer>
                )}
              </Card>
              <Card withBorder>
                <Group justify="space-between" mb="sm">
                  <Text fw={600}>New recordings</Text>
                  <Badge variant="light">{rows.length}</Badge>
                </Group>
                <Text size="xs" c="dimmed" mb="sm">Voice archived in the last 15 minutes, kept on screen while this integration stays selected.</Text>
                <ErrorAlert error={recordings.error} />
                {recordings.isLoading ? <Loading /> : rows.length === 0 ? <Text size="sm" c="dimmed">No new voice recordings in the last 15 minutes.</Text> : (
                  <Table.ScrollContainer minWidth={480}>
                    <Table verticalSpacing={4}>
                      <Table.Thead>
                        <Table.Tr>
                          <Table.Th w={40} />
                          <Table.Th>Start</Table.Th><Table.Th>Duration</Table.Th><Table.Th>Parties</Table.Th><Table.Th>Router</Table.Th><Table.Th>Logger</Table.Th>
                        </Table.Tr>
                      </Table.Thead>
                      <Table.Tbody>
                        {rows.map((r) => (
                          <Table.Tr key={r.id} data-playing={r.id === playId || undefined}>
                            <Table.Td>
                              {r.can.replay ? (
                                <Tooltip label="Play">
                                  <ActionIcon variant={r.id === playId ? 'filled' : 'light'} radius="xl" size="sm" aria-label={`Play recording ${dateTime(r.start_time)}`} onClick={() => setPlayId(r.id)}>
                                    <IconPlayerPlay size={14} />
                                  </ActionIcon>
                                </Tooltip>
                              ) : (
                                <Tooltip label={`Playing is not included for ${r.org_unit_name}`}>
                                  <ActionIcon variant="subtle" radius="xl" size="sm" disabled aria-label="Playback not permitted"><IconPlayerPlay size={14} /></ActionIcon>
                                </Tooltip>
                              )}
                            </Table.Td>
                            <Table.Td><Text size="sm">{dateTime(r.start_time)}</Text></Table.Td>
                            <Table.Td><Text size="sm">{duration(r.duration_ms)}</Text></Table.Td>
                            <Table.Td>
                              <Text size="sm">{r.trader_name || r.local_party || '—'}</Text>
                              <Text size="xs" c="dimmed">{r.counterparty || r.remote_party || '—'}</Text>
                            </Table.Td>
                            <Table.Td><Text size="sm">{r.router_name || '—'}</Text></Table.Td>
                            <Table.Td><Text size="sm">{r.logger_name || '—'}</Text></Table.Td>
                          </Table.Tr>
                        ))}
                      </Table.Tbody>
                    </Table>
                  </Table.ScrollContainer>
                )}
              </Card>
            </SimpleGrid>
          )}
          {playId && (
            <PlaybackPanel
              recordingId={playId}
              onClose={() => setPlayId(null)}
              onPrev={playPos > 0 ? () => setPlayId(rows[playPos - 1].id) : null}
              onNext={playPos >= 0 && playPos < rows.length - 1 ? () => setPlayId(rows[playPos + 1].id) : null}
              position={playPos >= 0 ? `${playPos + 1} of ${rows.length}` : null}
            />
          )}
        </Stack>
      )}
    </>
  );
}
