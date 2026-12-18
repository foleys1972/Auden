import { Anchor, Badge, Card, Center, Group, SimpleGrid, Table, Text } from '@mantine/core';
import { IconArrowRight } from '@tabler/icons-react';
import { useQuery } from '@tanstack/react-query';
import { Fragment } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { ErrorAlert, Loading, PageHeader } from '../components/common';
import { dateTime, time } from '../format';

interface Server {
  id: number; name: string; enabled: boolean; mode: string; lastSeenAt: string | null; online: boolean; activeCalls: number; detail: string | null;
}
interface Call {
  id: number; state: string; stage: string | null; receivedAt: string; doneAt: string | null; startTime: string; recordingId: number | null;
  localParty: string | null; remoteParty: string | null; loggerName: string; transcriberName: string | null;
  claimed: boolean; lines: number; error: string | null;
}
interface Flow {
  queued: number; archiving: number; waitingTranscript: number; transcribing: number; failed: number;
  oldestQueue: string | null; oldestTranscript: string | null; archived10m: number; finished10m: number;
  lastHour: { total: number; queued: number; archiving: number; waitingTranscript: number; transcribing: number; done: number };
}
interface Body { flow: Flow; servers: Server[]; now: Call[]; recent: Call[] }

const Stat = ({ label, value, sub, color }: { label: string; value: React.ReactNode; sub?: React.ReactNode; color?: string }) => (
  <Card withBorder style={{ flex: '1 1 12rem', minWidth: '11rem' }}>
    <Text size="xs" c="dimmed" tt="uppercase" fw={600}>{label}</Text>
    <Text fz={28} fw={700} c={color}>{value}</Text>
    {sub && <Text size="xs" c="dimmed">{sub}</Text>}
  </Card>
);

function waited(iso: string | null) {
  if (!iso) return null;
  const min = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  if (min < 1) return 'just arrived';
  if (min < 60) return `oldest ${min} min`;
  const h = Math.floor(min / 60);
  return `oldest ${h}h ${min % 60}m`;
}

function step(c: Call) {
  if (c.state === 'processing') {
    if (c.stage === 'analysed') return 'Speech checked';
    if (c.stage === 'combined') return 'Combining the sides';
    if (c.stage === 'encoded' || c.stage === 'transcribed') return 'Writing to the archive';
    return 'Archiving';
  }
  if (c.claimed) return 'Transcribing';
  return 'Waiting for a transcript';
}

function parties(c: Call) {
  return (
    <>
      <Text size="sm">{c.localParty || '—'}</Text>
      <Text size="xs" c="dimmed">{c.remoteParty || ''}</Text>
    </>
  );
}

export function TranscriptionPage() {
  const { data, isLoading, error } = useQuery({
    queryKey: ['transcription'],
    queryFn: () => api.get<Body>('/api/transcription'),
    refetchInterval: 3000,
  });
  if (isLoading) return <Loading />;
  if (error || !data) return <ErrorAlert error={error} />;
  const f = data.flow;
  const h = f.lastHour;
  const stages = [
    { label: 'Waiting to be archived', value: f.queued, sub: waited(f.oldestQueue), color: f.queued ? 'orange' : undefined },
    { label: 'Archiving now', value: f.archiving, sub: 'speech, then the archive', color: f.archiving ? 'indigo' : undefined },
    { label: 'Waiting for a transcript', value: f.waitingTranscript, sub: waited(f.oldestTranscript), color: f.waitingTranscript ? 'blue' : undefined },
    { label: 'Being transcribed', value: f.transcribing, sub: data.servers.some((s) => s.online) ? 'server in service' : 'no server in service', color: f.transcribing ? 'teal' : undefined },
  ];

  return (
    <>
      <PageHeader title="Transcription" description="Where calls are in the process. A call is written to the archive first, so it can be searched, and a transcription server adds the lines afterwards. This page refreshes as the work moves." />

      <Group gap="xs" align="stretch" wrap="nowrap" style={{ overflowX: 'auto' }}>
        {stages.map((s, i) => (
          <Fragment key={s.label}>
            <Stat label={s.label} value={s.value} sub={s.sub} color={s.color} />
            {i < stages.length - 1 && <Center><IconArrowRight size={18} color="var(--mantine-color-dimmed)" /></Center>}
          </Fragment>
        ))}
      </Group>

      <SimpleGrid cols={{ base: 2, md: 4 }} mt="md">
        <Stat label="Archived, last 10 min" value={f.archived10m} sub="written to the archive" />
        <Stat label="Transcripts, last 10 min" value={f.finished10m} sub="lines added, then finished" />
        <Stat label="Last hour, still moving" value={h.total - h.done} sub={h.total ? `${h.queued + h.archiving} to archive · ${h.waitingTranscript + h.transcribing} for a transcript · ${h.done} finished` : 'no calls arrived'} color={h.total - h.done ? 'orange' : 'green'} />
        <Stat label="Needs attention" value={f.failed} sub={f.failed ? 'could not be archived' : 'none'} color={f.failed ? 'red' : undefined} />
      </SimpleGrid>

      <Card withBorder mt="md">
        <Text fw={600} mb="xs">Transcription servers</Text>
        {data.servers.length === 0 ? <Text size="sm" c="dimmed">No transcription server is registered. Calls still go into the archive.</Text> : (
          <Table>
            <Table.Thead><Table.Tr><Table.Th>Server</Table.Th><Table.Th>Status</Table.Th><Table.Th>Now</Table.Th><Table.Th>Last seen</Table.Th></Table.Tr></Table.Thead>
            <Table.Tbody>
              {data.servers.map((s) => (
                <Table.Tr key={s.id}>
                  <Table.Td><Text size="sm">{s.name}</Text>{s.detail && <Text size="xs" c="dimmed">{s.detail}</Text>}</Table.Td>
                  <Table.Td>{!s.enabled ? <Badge color="gray">disabled</Badge> : s.online && s.mode === 'active' ? <Badge color="green" variant="light">in service</Badge> : <Badge color={s.online ? 'blue' : 'red'} variant="light">{s.online ? s.mode : 'offline'}</Badge>}</Table.Td>
                  <Table.Td><Text size="sm">{s.activeCalls ? `${s.activeCalls} call${s.activeCalls === 1 ? '' : 's'}` : 'Idle'}</Text></Table.Td>
                  <Table.Td><Text size="sm">{s.lastSeenAt ? dateTime(s.lastSeenAt) : 'Never'}</Text></Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </Card>

      <Card withBorder mt="md">
        <Text fw={600} mb="xs">Happening now</Text>
        {data.now.length === 0 ? <Text size="sm" c="dimmed">Nothing is being archived or transcribed at this moment. Work waiting in the steps above is taken next.</Text> : (
          <Table>
            <Table.Thead><Table.Tr><Table.Th>Step</Table.Th><Table.Th>Call</Table.Th><Table.Th>Parties</Table.Th><Table.Th>Where</Table.Th></Table.Tr></Table.Thead>
            <Table.Tbody>
              {data.now.map((c) => (
                <Table.Tr key={c.id}>
                  <Table.Td><Badge variant="light" color={c.claimed ? 'teal' : 'indigo'}>{step(c)}</Badge></Table.Td>
                  <Table.Td>
                    <Text size="sm">{time(c.startTime)}</Text>
                    {c.recordingId
                      ? <Anchor component={Link} to={`/recordings/${c.recordingId}`} size="xs">Open</Anchor>
                      : <Text size="xs" c="dimmed">Not in the archive yet</Text>}
                  </Table.Td>
                  <Table.Td>{parties(c)}</Table.Td>
                  <Table.Td><Text size="sm">{c.claimed ? (c.transcriberName || 'Transcription server') : c.loggerName}</Text></Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </Card>

      <Card withBorder mt="md">
        <Text fw={600} mb="xs">Just finished</Text>
        {data.recent.length === 0 ? <Text size="sm" c="dimmed">No call has finished in the last 30 minutes.</Text> : (
          <Table>
            <Table.Thead><Table.Tr><Table.Th>Finished</Table.Th><Table.Th>Call</Table.Th><Table.Th>Parties</Table.Th><Table.Th>Transcript</Table.Th></Table.Tr></Table.Thead>
            <Table.Tbody>
              {data.recent.map((c) => (
                <Table.Tr key={c.id}>
                  <Table.Td><Text size="sm">{c.doneAt ? time(c.doneAt) : '—'}</Text></Table.Td>
                  <Table.Td>
                    <Text size="sm">{time(c.startTime)}</Text>
                    {c.recordingId && <Anchor component={Link} to={`/recordings/${c.recordingId}`} size="xs">Open</Anchor>}
                  </Table.Td>
                  <Table.Td>{parties(c)}</Table.Td>
                  <Table.Td><Badge color={c.lines ? 'green' : 'gray'} variant="light">{c.lines ? `${c.lines} lines` : 'No lines'}</Badge></Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </Card>
    </>
  );
}
