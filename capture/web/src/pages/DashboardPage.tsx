import { Card, Group, SimpleGrid, Stack, Table, Text, Title, Tooltip, Anchor } from '@mantine/core';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import dayjs from 'dayjs';
import { api } from '../api';
import { useAuth } from '../auth';
import { ErrorAlert, LineTypeBadge, Loading, PageHeader } from '../components/common';
import { LiveRecordings } from '../components/LiveRecordings';
import { bytes, dateTime, duration } from '../format';

interface Dashboard {
  totals: { archived: number; today: number; week: number; duration_ms: number; bytes: number; integrity_failed: number; expiring_30d: number; not_enriched: number; missed_24h: number };
  perDay: { day: string; recordings: number }[];
  activeHolds: number;
  exports: { building: number; ready: number };
  recentActivity: { id: number; at: string; username: string; action: string; target_type: string | null; target_id: string | null }[];
  byLineType: { type: string; n: number }[];
}

function Stat({ label, value, hint, to, color }: { label: string; value: React.ReactNode; hint?: string; to?: string; color?: string }) {
  const body = (
    <Card withBorder padding="lg" h="100%" w="100%" style={{ display: 'flex', flexDirection: 'column', minHeight: 148 }}>
      <Text size="xs" c="dimmed" tt="uppercase" fw={700} style={{ letterSpacing: '0.04em' }}>{label}</Text>
      <Text fz={28} fw={650} lh={1.1} mt={10} c={color}>{value}</Text>
      <Tooltip label={hint} disabled={!hint} multiline maw={280} position="bottom-start">
        <Text size="xs" c="dimmed" mt="auto" pt="sm" lineClamp={2} style={{ minHeight: '2.5em' }}>{hint || ' '}</Text>
      </Tooltip>
    </Card>
  );
  return to ? <Anchor component={Link} to={to} underline="never" c="inherit" h="100%" style={{ display: 'flex' }}>{body}</Anchor> : body;
}

export function DashboardPage() {
  const { session, can } = useAuth();
  const { data, isLoading, error } = useQuery({ queryKey: ['dashboard'], queryFn: () => api.get<Dashboard>('/api/dashboard'), refetchInterval: 30_000 });
  if (isLoading) return <Loading />;
  if (error || !data) return <ErrorAlert error={error} />;
  const t = data.totals;
  const max = Math.max(1, ...data.perDay.map((d) => d.recordings));

  return (
    <>
      <PageHeader title="Dashboard" description={`Scope: ${session!.user.orgPath.join(' › ')}`} />
      <SimpleGrid cols={{ base: 2, md: 3, lg: 6 }} spacing="md">
        <Stat label="Recordings today" value={t.today} hint={`${t.week} in the last 7 days`} to="/recordings" />
        <Stat label="Archived" value={t.archived.toLocaleString()} hint={`${duration(t.duration_ms)} of audio · ${bytes(t.bytes)}`} />
        <Stat label="Active legal holds" value={data.activeHolds} to={can('holds.view') ? '/holds' : undefined} />
        <Stat label="Missed recordings (24h)" value={t.missed_24h} color={t.missed_24h ? 'red' : undefined}
          hint="Calls reported by WBA with no recording" to={can('archive.view') ? '/completeness' : undefined} />
        <Stat label="Not enriched" value={t.not_enriched} color={t.not_enriched ? 'yellow.8' : undefined} hint="SIPREC turret calls with no turret call metadata (WBA) matched. Cisco BiB calls carry their own metadata and are not counted" to="/recordings?metadataStatus=siprec_only" />
        <Stat label="Integrity failures" value={t.integrity_failed} color={t.integrity_failed ? 'red' : undefined}
          hint={`${t.expiring_30d} recordings reach retention in 30 days`} to={can('archive.view') ? '/archive' : undefined} />
      </SimpleGrid>

      {can('recordings.live') && <LiveRecordings />}

      <SimpleGrid cols={{ base: 1, lg: 3 }} spacing="md" mt="md">
        <Card withBorder style={{ gridColumn: 'span 2' }}>
          <Title order={5} mb="sm">Recordings per day (last 14 days)</Title>
          <div className="bar-chart">
            {data.perDay.map((d) => (
              <Tooltip key={d.day} label={`${dayjs(d.day).format('ddd DD MMM')}: ${d.recordings}`}>
                <div className="bar" style={{ height: `${(d.recordings / max) * 100}%` }} />
              </Tooltip>
            ))}
          </div>
          <Group justify="space-between" mt={4}>
            <Text size="xs" c="dimmed">{dayjs(data.perDay[0]?.day).format('DD MMM')}</Text>
            <Text size="xs" c="dimmed">Today</Text>
          </Group>
        </Card>
        <Card withBorder>
          <Title order={5} mb="sm">By wire type (30 days)</Title>
          <Stack gap={6}>
            {data.byLineType.length === 0 && <Text c="dimmed" size="sm">No recordings yet</Text>}
            {data.byLineType.map((b) => (
              <Group key={b.type} justify="space-between">
                {b.type === 'unassigned' ? <Text size="sm">Unassigned</Text> : <LineTypeBadge type={b.type} />}
                <Text fw={500}>{b.n}</Text>
              </Group>
            ))}
            {can('exports.view') && (
              <Text size="sm" mt="sm">Exports: {data.exports.building} building, {data.exports.ready} ready to download</Text>
            )}
          </Stack>
        </Card>
      </SimpleGrid>

      {data.recentActivity.length > 0 && (
        <Card withBorder mt="md">
          <Group justify="space-between" mb="sm">
            <Title order={5}>Recent activity</Title>
            <Anchor component={Link} to="/audit" size="sm">Full audit log</Anchor>
          </Group>
          <Table.ScrollContainer minWidth={600}>
            <Table>
              <Table.Tbody>
                {data.recentActivity.map((a) => (
                  <Table.Tr key={a.id}>
                    <Table.Td w={190}><Text size="sm">{dateTime(a.at)}</Text></Table.Td>
                    <Table.Td w={140}><Text size="sm">{a.username}</Text></Table.Td>
                    <Table.Td><Text size="sm" className="mono">{a.action}</Text></Table.Td>
                    <Table.Td><Text size="sm" c="dimmed" className="mono">{a.target_type ? `${a.target_type} ${a.target_id ?? ''}` : ''}</Text></Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          </Table.ScrollContainer>
        </Card>
      )}
    </>
  );
}
