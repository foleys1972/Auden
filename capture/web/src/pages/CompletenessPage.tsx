import { Alert, Anchor, Badge, Card, Group, SegmentedControl, SimpleGrid, Table, Text } from '@mantine/core';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api, qs } from '../api';
import { ErrorAlert, Loading, PageHeader } from '../components/common';
import { dateTime } from '../format';

interface Report {
  from: string; to: string; graceMinutes: number;
  calls: { total: number; matched: number; missed: number; pending: number };
  recordings: { total: number; not_enriched: number };
  unverifiedSources: { integration_id: number | null; integration_name: string; recordings: number }[];
  missed: { id: number; call_ref: string; sip_call_id: string | null; login: string | null; turret: string | null; local_extension: string | null;
    remote_extension: string | null; direction: string | null; last_state: string | null; start_time: string; end_time: string | null;
    integration_name: string; integration_id: number; trader_name: string | null }[];
}

const WINDOWS: Record<string, number> = { '1h': 1, '24h': 24, '7d': 168, '30d': 720 };

const Stat = ({ label, value, sub, color }: { label: string; value: React.ReactNode; sub?: React.ReactNode; color?: string }) => (
  <Card withBorder><Text size="xs" c="dimmed" tt="uppercase" fw={600}>{label}</Text><Text fz={26} fw={600} c={color}>{value}</Text>{sub && <Text size="xs" c="dimmed">{sub}</Text>}</Card>
);

export function CompletenessPage() {
  const [win, setWin] = useState('24h');
  const from = new Date(Date.now() - WINDOWS[win] * 3600000).toISOString();
  const { data, isLoading, error } = useQuery({
    queryKey: ['completeness', win],
    queryFn: () => api.get<Report>(`/api/completeness${qs({ from })}`),
    refetchInterval: 30000,
  });
  if (isLoading) return <Loading />;
  if (error || !data) return <ErrorAlert error={error} />;
  const c = data.calls;
  const pct = c.total ? Math.round((c.matched / c.total) * 1000) / 10 : null;

  return (
    <>
      <PageHeader title="Recording completeness" description="Every call from a WBA feed assigned to a SIPREC integration should have a recording from that integration. Calls without one are possible missed recordings."
        actions={<SegmentedControl value={win} onChange={setWin} data={Object.keys(WINDOWS).map((k) => ({ value: k, label: `Last ${k}` }))} />} />
      <SimpleGrid cols={{ base: 2, md: 4 }}>
        <Stat label="Calls reported" value={c.total} sub="by metadata systems" />
        <Stat label="Recorded & matched" value={pct == null ? 'No data' : `${pct}%`} sub={`${c.matched} calls`} color={pct == null ? undefined : pct < 100 && c.missed ? 'orange' : 'green'} />
        <Stat label="Possibly missed" value={c.missed} color={c.missed ? 'red' : undefined} sub={`no recording ${data.graceMinutes} min after the call`} />
        <Stat label="Not enriched" value={<Anchor component={Link} to="/recordings?metadataStatus=siprec_only" inherit>{data.recordings.not_enriched}</Anchor>}
          sub={`SIPREC recordings whose WBA feed has not matched, of ${data.recordings.total} recordings`} />
      </SimpleGrid>
      {c.pending > 0 && <Text size="sm" c="dimmed" mt="xs">{c.pending} call(s) are still within the {data.graceMinutes}-minute grace period.</Text>}
      {data.unverifiedSources.length > 0 && (
        <Alert color="orange" title="Capture completeness cannot be independently verified" mt="md">
          These sources have archived recordings but no enabled, assigned independent WBA feed: {data.unverifiedSources.map((s) => `${s.integration_name} (${s.recordings})`).join(', ')}.
          SIPREC recordings alone cannot prove that every source call was recorded.
        </Alert>
      )}

      <Card withBorder mt="md">
        <Text fw={600} mb="xs">Possibly missed recordings</Text>
        {data.missed.length === 0 ? <Alert color={c.total ? 'green' : 'gray'} variant="light">{c.total ? 'No reported calls are currently past the grace period without a recording.' : 'No source calls were reported for this period; completeness is unknown.'}</Alert> : (
          <Table.ScrollContainer minWidth={900}>
            <Table>
              <Table.Thead><Table.Tr><Table.Th>Call started</Table.Th><Table.Th>Ended</Table.Th><Table.Th>Trader / login</Table.Th><Table.Th>Turret</Table.Th><Table.Th>Extensions</Table.Th><Table.Th>Call ref</Table.Th><Table.Th>Source</Table.Th></Table.Tr></Table.Thead>
              <Table.Tbody>
                {data.missed.map((m) => (
                  <Table.Tr key={m.id}>
                    <Table.Td><Text size="sm">{dateTime(m.start_time)}</Text></Table.Td>
                    <Table.Td><Text size="sm">{m.end_time ? dateTime(m.end_time) : <Badge size="xs" color="gray">no end event</Badge>}</Text></Table.Td>
                    <Table.Td><Text size="sm">{m.trader_name || '—'}</Text><Text size="xs" c="dimmed" className="mono">{m.login}</Text></Table.Td>
                    <Table.Td><Text size="sm">{m.turret || '—'}</Text></Table.Td>
                    <Table.Td className="mono"><Text size="sm">{m.local_extension || '—'} → {m.remote_extension || '—'}</Text></Table.Td>
                    <Table.Td className="mono"><Text size="sm">{m.call_ref}</Text></Table.Td>
                    <Table.Td><Anchor component={Link} to={`/integrations/${m.integration_id}`} size="sm">{m.integration_name}</Anchor></Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          </Table.ScrollContainer>
        )}
        <Group mt="sm"><Text size="xs" c="dimmed">Check the recorder for that site (Integrations → Recorders): offline nodes, a full spool or upload errors are the usual causes.</Text></Group>
      </Card>
    </>
  );
}
