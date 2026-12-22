import { Anchor, Badge, Button, Card, Group, NumberInput, SegmentedControl, SimpleGrid, Switch, Table, Text, TextInput, Tooltip } from '@mantine/core';
import { IconDownload, IconSearch } from '@tabler/icons-react';
import { useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api } from '../api';
import { useAuth } from '../auth';
import { ErrorAlert, Loading, OrgUnitSelect, PageHeader } from '../components/common';
import { CHANNEL_LABEL, MEDIA_LABEL, dateTime } from '../format';

type CellState = 'ok' | 'stale' | 'never';
type RowState = CellState | 'gap';
interface Cell { state: CellState; at?: string; recordingId?: number; purged?: boolean }
interface Row {
  traderId: number; name: string; login: string; extension: string | null; orgUnit: string; left: boolean;
  last: { at: string; recordingId: number; type: string; purged: boolean } | null;
  cells: Record<string, Cell>; status: RowState;
}
interface Report {
  by: 'channel' | 'media'; staleDays: number; generatedAt: string; columns: { key: string }[];
  totals?: { people: number; ok: number; stale: number; gap?: number; never: number }; rows: Row[];
}

const STATE_COLOR: Record<RowState, string> = { ok: 'green', stale: 'orange', gap: 'orange', never: 'red' };
const typeLabel = (k: string) => CHANNEL_LABEL[k] || MEDIA_LABEL[k] || k;

/** 5 min ago, 3 h ago, 2 d ago, 6 wk ago, 4 mo ago */
function age(iso: string) {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  const d = s / 86400;
  if (d < 14) return `${Math.round(d)} d ago`;
  if (d < 90) return `${Math.round(d / 7)} wk ago`;
  if (d < 730) return `${Math.round(d / 30)} mo ago`;
  return `${Math.round(d / 365)} yr ago`;
}

function CellView({ c }: { c?: Cell }) {
  if (!c) return <Text size="sm" c="dimmed" aria-label="Not used">—</Text>;
  if (c.state === 'never') {
    return (
      <Tooltip label="Mapped to an integration that records this, but never recorded on it">
        <Badge color="red" variant="light" size="sm">Never</Badge>
      </Tooltip>
    );
  }
  return (
    <Tooltip label={`${dateTime(c.at)}${c.purged ? ' · audio purged at the end of retention' : ''}`}>
      <Anchor component={Link} to={`/recordings/${c.recordingId}`} size="sm" c={c.state === 'stale' ? 'orange' : undefined} fw={c.state === 'stale' ? 600 : undefined}>
        {age(c.at!)}{c.purged ? ' (purged)' : ''}
      </Anchor>
    </Tooltip>
  );
}

export function LastRecordedPage() {
  const { can } = useAuth();
  const [sp, setSp] = useSearchParams();
  const f = {
    by: sp.get('by') === 'media' ? 'media' : 'channel',
    staleDays: sp.get('staleDays') || '7',
    show: sp.get('show') || 'all',
    orgUnitId: sp.get('orgUnitId') || '',
    includeLeavers: sp.get('includeLeavers') === 'true',
    q: sp.get('q') || '',
  };
  const [q, setQ] = useState(f.q);
  const set = (k: string, v: string | null) => {
    const n = new URLSearchParams(sp);
    if (v === null || v === '') n.delete(k); else n.set(k, v);
    setSp(n, { replace: true });
  };
  const query = useMemo(() => {
    const p = new URLSearchParams({ by: f.by, staleDays: f.staleDays, show: f.show });
    if (f.orgUnitId) p.set('orgUnitId', f.orgUnitId);
    if (f.includeLeavers) p.set('includeLeavers', 'true');
    if (f.q) p.set('q', f.q);
    return p.toString();
  }, [f.by, f.staleDays, f.show, f.orgUnitId, f.includeLeavers, f.q]);
  const { data, isLoading, error, isFetching } = useQuery({
    queryKey: ['last-recorded', query], queryFn: () => api.get<Report>(`/api/reports/last-recorded?${query}`), placeholderData: (prev) => prev,
  });

  return (
    <>
      <PageHeader
        title="Last recorded"
        description="Each person's most recent recording for every type of interaction. Use it to find people who have stopped being recorded on a channel."
        actions={
          <Tooltip label="Download this report as a spreadsheet, with the date of each person's last recording per interaction type. The download is audited.">
            <Button component="a" href={`/api/reports/last-recorded.csv?${query}`} variant="default" leftSection={<IconDownload size={16} />}>Export CSV</Button>
          </Tooltip>
        }
      />

      <Card withBorder mb="md">
        <Group align="flex-end" gap="md" wrap="wrap">
          <TextInput label="Person" placeholder="Name, login or extension" leftSection={<IconSearch size={14} />} value={q}
            onChange={(e) => setQ(e.currentTarget.value)} onBlur={() => set('q', q.trim())} onKeyDown={(e) => { if (e.key === 'Enter') set('q', q.trim()); }} w={240} />
          <OrgUnitSelect label="Org unit" clearable value={f.orgUnitId || null} onChange={(v) => set('orgUnitId', v)} w={220} />
          <div>
            <Text size="sm" fw={500} mb={4}>Columns</Text>
            <SegmentedControl size="sm" value={f.by} onChange={(v) => set('by', v === 'channel' ? null : v)}
              data={[{ value: 'channel', label: 'Interaction type' }, { value: 'media', label: 'Call / video / chat' }]} />
          </div>
          <NumberInput label="Amber after (days)" min={1} max={3650} value={Number(f.staleDays)} onChange={(v) => set('staleDays', String(v || 7))} w={150}
            description="no recording for this long" />
          <div>
            <Text size="sm" fw={500} mb={4}>Show</Text>
            <SegmentedControl size="sm" value={f.show} onChange={(v) => set('show', v === 'all' ? null : v)}
              data={[{ value: 'all', label: 'Everyone' }, { value: 'stale', label: 'Needs attention' }, { value: 'never', label: 'Never recorded' }]} />
          </div>
          <Switch label="Include people who have left" checked={f.includeLeavers} onChange={(e) => set('includeLeavers', e.currentTarget.checked ? 'true' : null)} mb={8} />
        </Group>
      </Card>

      {isLoading ? <Loading /> : error || !data ? <ErrorAlert error={error} /> : (
        <>
          {data.totals && (
            <SimpleGrid cols={{ base: 2, md: 5 }} mb="md">
              <Card withBorder padding="sm"><Text size="xs" c="dimmed">People</Text><Text size="xl" fw={700}>{data.totals.people}</Text></Card>
              <Card withBorder padding="sm"><Text size="xs" c="dimmed">All mapped channels recorded in the last {data.staleDays} days</Text><Text size="xl" fw={700} c="green">{data.totals.ok}</Text></Card>
              <Card withBorder padding="sm"><Text size="xs" c="dimmed">Not recorded for over {data.staleDays} days</Text><Text size="xl" fw={700} c={data.totals.stale ? 'orange' : undefined}>{data.totals.stale}</Text></Card>
              <Card withBorder padding="sm"><Text size="xs" c="dimmed">Recorded, but missing on a mapped channel</Text><Text size="xl" fw={700} c={data.totals.gap ? 'orange' : undefined}>{data.totals.gap ?? 0}</Text></Card>
              <Card withBorder padding="sm"><Text size="xs" c="dimmed">Never recorded at all</Text><Text size="xl" fw={700} c={data.totals.never ? 'red' : undefined}>{data.totals.never}</Text></Card>
            </SimpleGrid>
          )}
          <Card withBorder p={0} style={{ opacity: isFetching ? 0.7 : 1 }}>
            <Table.ScrollContainer minWidth={700}>
              <Table striped stickyHeader>
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>Person</Table.Th>
                    <Table.Th>Org unit</Table.Th>
                    <Table.Th>Status</Table.Th>
                    <Table.Th>Last recording</Table.Th>
                    {data.columns.map((c) => <Table.Th key={c.key}>{typeLabel(c.key)}</Table.Th>)}
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {data.rows.length === 0 && (
                    <Table.Tr><Table.Td colSpan={4 + data.columns.length}><Text size="sm" c="dimmed" ta="center" py="md">Nobody matches these filters.</Text></Table.Td></Table.Tr>
                  )}
                  {data.rows.map((r) => (
                    <Table.Tr key={r.traderId}>
                      <Table.Td>
                        {can('org.view') ? <Anchor component={Link} to={`/organisation/traders/${r.traderId}`} size="sm" fw={500}>{r.name}</Anchor> : <Text size="sm" fw={500}>{r.name}</Text>}
                        <Text size="xs" c="dimmed">{r.login}{r.extension ? ` · ext ${r.extension}` : ''}{r.left ? ' · left' : ''}</Text>
                      </Table.Td>
                      <Table.Td><Text size="sm">{r.orgUnit}</Text></Table.Td>
                      <Table.Td>
                        <Badge color={STATE_COLOR[r.status]} variant="light" size="sm">
                          {r.status === 'ok' ? 'Recorded' : r.status === 'stale' ? `Over ${data.staleDays} d` : r.status === 'gap' ? 'Missing channel' : 'Never'}
                        </Badge>
                      </Table.Td>
                      <Table.Td>
                        {r.last ? (
                          <>
                            <CellView c={{ state: r.status === 'ok' ? 'ok' : new Date(r.last.at).getTime() < Date.now() - data.staleDays * 86400000 ? 'stale' : 'ok', at: r.last.at, recordingId: r.last.recordingId, purged: r.last.purged }} />
                            <Text size="xs" c="dimmed">{typeLabel(r.last.type)}</Text>
                          </>
                        ) : <Text size="sm" c="red">No recordings</Text>}
                      </Table.Td>
                      {data.columns.map((c) => <Table.Td key={c.key}><CellView c={r.cells[c.key]} /></Table.Td>)}
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            </Table.ScrollContainer>
          </Card>
          <Text size="xs" c="dimmed" mt="xs">
            Generated {dateTime(data.generatedAt)}. A person counts as recorded on a call or chat when they are its trader or a matched participant. “Never” means the person has an identity on an integration that records that type, but no recording of it.
          </Text>
        </>
      )}
    </>
  );
}
