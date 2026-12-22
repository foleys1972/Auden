import {
  ActionIcon, Alert, Anchor, Badge, Button, Card, Code, Group, Modal, NumberInput, PasswordInput, SegmentedControl, Select,
  SimpleGrid, Stack, Switch, Table, Tabs, TagsInput, Text, TextInput, Textarea, Title, Tooltip,
} from '@mantine/core';
import { IconAlertTriangle, IconPlus, IconRefresh, IconSearch, IconSend, IconTrash } from '@tabler/icons-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Fragment, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { useAuth } from '../auth';
import { ErrorAlert, Loading, PageHeader, notifyError, notifyOk } from '../components/common';
import { bytes, dateTime, duration, QUALITY_LABEL, time } from '../format';

type Health = 'ok' | 'warning' | 'critical' | 'maintenance' | 'disabled';
interface NodeRow {
  id: number; name: string; role: 'logger' | 'router' | 'importer' | 'oversight' | 'transcriber' | 'reviewer'; enabled: boolean; mode: string; online: boolean; lastSeenAt: string | null;
  site: string | null; groupId: number | null; address: string | null; hostname: string | null; version: string | null;
  activeCalls: number; limit: number | null; spool: number; uploadErrors: number; notPlaced: number | null;
  quality: { total: number; flagged: number } | null; errorsLastHour: number; alerts: { id: number; severity: string; title: string; acknowledged: boolean }[]; health: Health;
  /** the console's own SIP check of the node */
  sip: { state: 'answering' | 'not_answering' | 'unreachable' | 'unknown'; code?: number | null; error?: string | null; address?: string; rttMs?: number | null } | null;
}
interface GroupRow {
  id: number; name: string; site: string; redundancy: string; minActive: number; callsPerLogger: number | null; sources: string[];
  loggers: number; available: number; activeCalls: number; capacity: number; alerts: { id: number; severity: string; title: string; acknowledged: boolean }[]; health: Health;
}
interface Overview {
  at: string; alerts: { critical: number; warning: number; info: number; unacknowledged: number; acknowledged: number };
  nodes: NodeRow[]; groups: GroupRow[]; recordingsLastHour: { total: number; flagged: number };
  processing: { waiting: number; old: number; failed: number; oldest: string | null };
  totals: { nodes: number; online: number; activeCalls: number; capacity: number; spool: number };
  database: DatabaseHealth;
}
type Rag = 'red' | 'amber' | 'green';
interface DatabaseHealth {
  rag: { status: Rag; reasons: string[] };
  state: 'ok' | 'slow' | 'down' | 'unknown'; slowSince: string | null; latencyMs: number | null; slowMs: number;
  checkedAt: string | null; lastOkAt: string | null; downSince: string | null; failures: number; error: string | null;
  recentOutage: { from: string; to: string; seconds: number; error: string | null } | null;
  target: { host: string; port: number; database: string | null } | null;
  pool: { size: number; idle: number; waiting: number; max: number | null };
  server: { version: string; uptimeSeconds: number; sizeBytes: number; connections: number; maxConnections: number; readOnly: boolean } | null;
}
interface AlertRow {
  id: number; rule: string; severity: 'info' | 'warning' | 'critical'; status: 'open' | 'resolved'; title: string; detail: string | null;
  target_type: string | null; target_id: string | null; target_name: string | null; first_at: string; last_at: string; resolved_at: string | null;
  acknowledged_at: string | null; acknowledged_by_name: string | null; ack_note: string | null;
}
interface EventRow {
  id: number; at: string; node_name: string; role: string | null; level: string; message: string; call_id: string | null; session_key: string | null; details: Record<string, unknown>;
}
interface Channel {
  id: number; name: string; type: 'email' | 'teams' | 'webhook' | 'syslog'; enabled: boolean; config: Record<string, any>; secretsSet: Record<string, boolean>;
  minSeverity: string; sendAlerts: boolean; sendLogsLevel: string | null; sendAudit: boolean;
  lastOkAt: string | null; lastError: string | null; lastErrorAt: string | null; failures: number;
}

const HEALTH_COLOR: Record<Health, string> = { ok: 'green', warning: 'orange', critical: 'red', maintenance: 'blue', disabled: 'gray' };
const HEALTH_LABEL: Record<Health, string> = { ok: 'Healthy', warning: 'Warning', critical: 'Critical', maintenance: 'Maintenance', disabled: 'Disabled' };
const SEV_COLOR: Record<string, string> = { critical: 'red', warning: 'orange', info: 'blue' };
const LEVEL_COLOR: Record<string, string> = { fatal: 'red', error: 'red', warn: 'orange', info: 'gray', debug: 'gray' };
const ROLE_LABEL: Record<string, string> = { logger: 'Logger', router: 'Router', importer: 'Import server', oversight: 'Auden Oversight', transcriber: 'Auden Oversight', reviewer: 'Auden Oversight' };
const ROLE_HEAD: Record<string, string> = { logger: 'Loggers', router: 'Routers', importer: 'Import servers', oversight: 'Auden Oversight' };
const TYPE_LABEL: Record<string, string> = { email: 'Email', teams: 'Microsoft Teams', webhook: 'Webhook', syslog: 'Syslog (SIEM)' };

const Dot = ({ h }: { h: Health }) => (
  <Tooltip label={HEALTH_LABEL[h]}><Badge circle size="xs" color={HEALTH_COLOR[h]} aria-label={HEALTH_LABEL[h]}> </Badge></Tooltip>
);

function Stat({ label, value, sub, color }: { label: string; value: React.ReactNode; sub?: React.ReactNode; color?: string }) {
  return (
    <Card withBorder padding="sm">
      <Text size="xs" c="dimmed">{label}</Text>
      <Text size="xl" fw={700} c={color}>{value}</Text>
      {sub && <Text size="xs" c="dimmed">{sub}</Text>}
    </Card>
  );
}

/* ------------------------------------------------------------------ overview */

const RAG_COLOR: Record<Rag, string> = { red: 'red', amber: 'orange', green: 'green' };
const RAG_LABEL: Record<Rag, string> = { red: 'Red', amber: 'Amber', green: 'Green' };
const RagBadge = ({ rag, size = 'md' }: { rag: Rag; size?: 'sm' | 'md' | 'lg' }) => (
  <Badge color={RAG_COLOR[rag]} variant="filled" size={size} aria-label={`RAG status ${RAG_LABEL[rag]}`}>{RAG_LABEL[rag]}</Badge>
);

const DB_COLOR: Record<DatabaseHealth['state'], string> = { ok: 'green', slow: 'orange', down: 'red', unknown: 'gray' };
const DB_LABEL: Record<DatabaseHealth['state'], string> = { ok: 'Connected', slow: 'Slow', down: 'Not reachable', unknown: 'Checking…' };

/** 3 d 4 h, 5 h 12 min, 8 min, 40 s */
function span(seconds: number) {
  const d = Math.floor(seconds / 86400), h = Math.floor((seconds % 86400) / 3600), m = Math.floor((seconds % 3600) / 60);
  return d ? `${d} d ${h} h` : h ? `${h} h ${m} min` : m ? `${m} min` : `${Math.round(seconds)} s`;
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <Text size="xs" c="dimmed">{label}</Text>
      <Text size="sm">{children}</Text>
    </div>
  );
}

/** The console's own check of its PostgreSQL database (server/services/db-health.js). */
function DatabaseCard({ d }: { d: DatabaseHealth }) {
  const s = d.server;
  const connPct = s ? Math.round((s.connections / s.maxConnections) * 100) : 0;
  return (
    <Card withBorder>
      <Group justify="space-between" mb="xs">
        <Group gap="xs">
          <Title order={5}>Database</Title>
          {d.rag && <RagBadge rag={d.rag.status} />}
          <Badge color={DB_COLOR[d.state]} variant="light">{DB_LABEL[d.state]}</Badge>
          {s?.readOnly && <Badge color="orange" variant="light">Read-only (standby)</Badge>}
        </Group>
        <Text size="xs" c="dimmed">checked {time(d.checkedAt)}</Text>
      </Group>
      {d.rag && d.rag.reasons.length > 0 && d.state !== 'down' && !d.recentOutage && (
        <Alert color={RAG_COLOR[d.rag.status]} variant="light" mb="sm">
          {d.rag.reasons.map((r) => <Text key={r} size="sm">{r}</Text>)}
        </Alert>
      )}
      {d.state === 'down' && (
        <Alert color="red" variant="light" icon={<IconAlertTriangle size={16} />} mb="sm">
          Not reachable since {dateTime(d.downSince)}{d.error ? `: ${d.error}` : ''}. Loggers keep recordings in their spools until it is back.
        </Alert>
      )}
      {d.state !== 'down' && d.recentOutage && (
        <Alert color="orange" variant="light" mb="sm">
          Was not reachable for {span(d.recentOutage.seconds)}, from {time(d.recentOutage.from)} to {time(d.recentOutage.to)}{d.recentOutage.error ? ` (${d.recentOutage.error})` : ''}.
        </Alert>
      )}
      <SimpleGrid cols={{ base: 2, sm: 4, lg: 7 }}>
        <Fact label="Server">{d.target ? <Code>{d.target.database} @ {d.target.host}:{d.target.port}</Code> : '—'}</Fact>
        <Fact label="Response time">
          <Text span size="sm" c={d.latencyMs != null && d.latencyMs > d.slowMs ? 'orange' : undefined}>{d.latencyMs != null ? `${d.latencyMs} ms` : '—'}</Text>
        </Fact>
        <Fact label="Console connections">
          {d.pool.size - d.pool.idle} in use / {d.pool.max ?? '—'}
          {d.pool.waiting > 0 && <Text span size="sm" c="orange"> · {d.pool.waiting} waiting</Text>}
        </Fact>
        <Fact label="All connections">
          <Text span size="sm" c={connPct >= 80 ? 'orange' : undefined}>{s ? `${s.connections} / ${s.maxConnections}` : '—'}</Text>
        </Fact>
        <Fact label="Size">{s ? bytes(s.sizeBytes) : '—'}</Fact>
        <Fact label="PostgreSQL">{s ? s.version.split(' ')[0] : '—'}</Fact>
        <Fact label="Up for">{s ? span(s.uptimeSeconds) : '—'}</Fact>
      </SimpleGrid>
    </Card>
  );
}

/** Shown when the overview itself cannot load: /api/health needs no session or database, so it still answers. */
function DatabaseDownBanner() {
  const { data } = useQuery({
    queryKey: ['health'], queryFn: () => api.get<{ ok: boolean; database: DatabaseHealth['state'] }>('/api/health'), refetchInterval: 10000,
  });
  if (data?.database !== 'down') return null;
  return (
    <Alert color="red" icon={<IconAlertTriangle size={16} />} title="The console cannot reach its database">
      Sign-in, search and replay are unavailable until it is back. Recording carries on: loggers keep calls in their spools and upload them when the database answers again.
    </Alert>
  );
}

function OverviewTab({ onAlerts }: { onAlerts: () => void }) {
  const { data, isLoading, error, refetch, isFetching } = useQuery({
    queryKey: ['monitoring', 'overview'], queryFn: () => api.get<Overview>('/api/monitoring/overview'), refetchInterval: 10000,
  });
  if (isLoading) return <Loading />;
  if (error || !data) return <Stack><DatabaseDownBanner /><ErrorAlert error={error} /></Stack>;
  const q = data.recordingsLastHour;
  const qPct = q.total ? Math.round((q.flagged / q.total) * 100) : 0;
  // nodes still reporting on the retired transcriber / reviewer roles are listed with Auden Oversight
  const groupRole = (r: string) => (r === 'transcriber' || r === 'reviewer' ? 'oversight' : r);
  const nodesByRole = (role: string) => data.nodes.filter((n) => groupRole(n.role) === role && (n.enabled || n.alerts.length));
  return (
    <Stack>
      <SimpleGrid cols={{ base: 2, sm: 4, lg: 7 }}>
        <Card withBorder padding="sm" style={{ cursor: 'pointer' }} onClick={onAlerts}>
          <Text size="xs" c="dimmed">Alerts to look at</Text>
          <Group gap="xs">
            <Text size="xl" fw={700} c={data.alerts.critical ? 'red' : undefined}>{data.alerts.critical}</Text><Text size="sm" c="dimmed">critical</Text>
            <Text size="xl" fw={700} c={data.alerts.warning ? 'orange' : undefined}>{data.alerts.warning}</Text><Text size="sm" c="dimmed">warning</Text>
          </Group>
          <Text size="xs" c="dimmed">{data.alerts.acknowledged} acknowledged, still open</Text>
        </Card>
        {data.database?.rag && (
          <Card withBorder padding="sm">
            <Text size="xs" c="dimmed">Database</Text>
            <Group gap="xs" mt={4}><RagBadge rag={data.database.rag.status} size="lg" /></Group>
            <Text size="xs" c="dimmed" mt={4} lineClamp={2}>
              {data.database.rag.reasons[0] || (data.database.latencyMs != null ? `answering in ${data.database.latencyMs} ms` : 'connected')}
            </Text>
          </Card>
        )}
        <Stat label="Nodes online" value={`${data.totals.online} / ${data.totals.nodes}`} color={data.totals.online < data.totals.nodes ? 'red' : undefined} />
        <Stat label="Calls recording now" value={data.totals.activeCalls} sub={`room for ${data.totals.capacity} in service`} />
        <Stat label="Recordings in the last hour" value={q.total} />
        <Stat label="With audio problems (last hour)" value={`${qPct}%`} sub={`${q.flagged} recording(s)`} color={qPct >= 10 ? 'orange' : undefined} />
        <Stat label="Waiting to upload / archive" value={`${data.totals.spool} / ${data.processing.waiting}`}
          sub={data.processing.failed ? `${data.processing.failed} could not be archived` : 'on nodes / being processed'} color={data.processing.failed ? 'red' : data.totals.spool > 200 || data.processing.old ? 'orange' : undefined} />
      </SimpleGrid>

      {data.database && <DatabaseCard d={data.database} />}

      <Card withBorder>
        <Group justify="space-between" mb="xs">
          <Title order={5}>Recording groups</Title>
          <Tooltip label={`Updated ${time(data.at)}`}><ActionIcon variant="subtle" onClick={() => refetch()} loading={isFetching} aria-label="Refresh"><IconRefresh size={16} /></ActionIcon></Tooltip>
        </Group>
        <Table.ScrollContainer minWidth={700}>
          <Table>
            <Table.Thead><Table.Tr><Table.Th /><Table.Th>Group</Table.Th><Table.Th>Site</Table.Th><Table.Th>Sources</Table.Th><Table.Th>Loggers in service</Table.Th><Table.Th>Calls / room</Table.Th><Table.Th>Alerts</Table.Th></Table.Tr></Table.Thead>
            <Table.Tbody>
              {data.groups.map((g) => (
                <Table.Tr key={g.id}>
                  <Table.Td><Dot h={g.health} /></Table.Td>
                  <Table.Td><Text size="sm" fw={500}>{g.name}</Text><Text size="xs" c="dimmed">{g.redundancy === '2n' ? '2N' : 'N+1'}{g.callsPerLogger ? ` · ${g.callsPerLogger} calls per logger` : ''}</Text></Table.Td>
                  <Table.Td><Text size="sm">{g.site}</Text></Table.Td>
                  <Table.Td><Text size="sm">{g.sources.join(', ') || '—'}</Text></Table.Td>
                  <Table.Td><Text size="sm" c={g.available < Math.max(1, g.minActive) ? 'red' : undefined}>{g.available} of {g.loggers}</Text></Table.Td>
                  <Table.Td><Text size="sm">{g.activeCalls} / {g.capacity}</Text></Table.Td>
                  <Table.Td>{g.alerts.map((a) => <Badge key={a.id} size="xs" color={a.acknowledged ? 'gray' : SEV_COLOR[a.severity]} variant={a.acknowledged ? 'outline' : 'light'} mr={4} title={a.acknowledged ? 'Acknowledged' : undefined}>{a.title}</Badge>)}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </Table.ScrollContainer>
      </Card>

      {(['logger', 'router', 'importer', 'oversight'] as const).map((role) => nodesByRole(role).length > 0 && (
        <Card withBorder key={role}>
          <Title order={5} mb="xs">{ROLE_HEAD[role]}</Title>
          <Table.ScrollContainer minWidth={800}>
            <Table>
              <Table.Thead>
                <Table.Tr>
                  <Table.Th /><Table.Th>Node</Table.Th><Table.Th>Site</Table.Th><Table.Th>State</Table.Th>
                  {role === 'logger' && <><Table.Th>Calls / limit</Table.Th><Table.Th>Audio problems (1 h)</Table.Th></>}
                  {role === 'router' && <Table.Th>Calls not placed</Table.Th>}
                  {role === 'importer' && <Table.Th>Imports running</Table.Th>}
                  {role === 'oversight' && <Table.Th>Transcribing</Table.Th>}
                  <Table.Th>Errors (1 h)</Table.Th><Table.Th>To upload</Table.Th><Table.Th>Alerts</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {nodesByRole(role).map((n) => (
                  <Table.Tr key={n.id}>
                    <Table.Td><Dot h={n.health} /></Table.Td>
                    <Table.Td><Text size="sm" fw={500}>{n.name}</Text><Text size="xs" c="dimmed" className="mono">{n.address || '—'}{n.hostname ? ` · ${n.hostname}` : ''}</Text></Table.Td>
                    <Table.Td><Text size="sm">{n.site || '—'}</Text></Table.Td>
                    <Table.Td><Text size="sm" c={!n.online && n.enabled ? 'red' : undefined}>{!n.enabled ? 'disabled' : !n.online ? 'offline' : n.mode === 'active' ? 'in service' : n.mode}</Text>
                      <Text size="xs" c="dimmed">last heartbeat {n.lastSeenAt ? time(n.lastSeenAt) : 'never'}</Text>
                      {n.sip && n.enabled && (
                        <Text size="xs" c={n.sip.state === 'not_answering' ? 'red' : n.sip.state === 'answering' && !n.online ? 'orange' : 'dimmed'} title={n.sip.error || (n.sip.address ? `SIP OPTIONS to ${n.sip.address}` : undefined)}>
                          {n.sip.state === 'answering' ? `answers calls${n.sip.code && n.sip.code !== 200 ? ` (${n.sip.code}: not taking new ones)` : ''}`
                            : n.sip.state === 'not_answering' ? 'does not answer calls'
                              : n.sip.state === 'unreachable' ? 'call check: the console cannot reach it' : 'call check: not yet run'}
                        </Text>
                      )}</Table.Td>
                    {role === 'logger' && <>
                      <Table.Td><Text size="sm">{n.activeCalls} / {n.limit ?? '—'}</Text></Table.Td>
                      <Table.Td>{n.quality ? <Anchor component={Link} to={`/recordings?quality=problems&recorderId=${n.id}&last=1h`} size="sm" c={n.quality.flagged ? 'orange' : undefined}>{n.quality.flagged} of {n.quality.total}</Anchor> : <Text size="sm" c="dimmed">no calls</Text>}</Table.Td>
                    </>}
                    {role === 'router' && <Table.Td><Text size="sm" c={n.notPlaced ? 'red' : undefined}>{n.notPlaced ?? 0} since start</Text></Table.Td>}
                    {role === 'importer' && <Table.Td><Text size="sm">{n.activeCalls}</Text></Table.Td>}
                    {role === 'oversight' && <Table.Td><Text size="sm">{n.activeCalls}</Text></Table.Td>}
                    <Table.Td><Text size="sm" c={n.errorsLastHour ? 'orange' : undefined}>{n.errorsLastHour}</Text></Table.Td>
                    <Table.Td><Text size="sm">{n.spool}{n.spool && n.uploadErrors ? ` · ${n.uploadErrors} errors` : ''}</Text></Table.Td>
                    <Table.Td>{n.alerts.map((a) => <Badge key={a.id} size="xs" color={a.acknowledged ? 'gray' : SEV_COLOR[a.severity]} variant={a.acknowledged ? 'outline' : 'light'} mr={4} title={a.acknowledged ? 'Acknowledged' : undefined}>{a.title}</Badge>)}</Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          </Table.ScrollContainer>
        </Card>
      ))}
    </Stack>
  );
}

/* ------------------------------------------------------------------ alerts */

function AlertsTab() {
  const { can } = useAuth();
  const qc = useQueryClient();
  const [status, setStatus] = useState('open');
  const [ack, setAck] = useState<AlertRow | null>(null);
  const [note, setNote] = useState('');
  const { data, isLoading, error } = useQuery({
    queryKey: ['monitoring', 'alerts', status], queryFn: () => api.get<{ alerts: AlertRow[] }>(`/api/monitoring/alerts?status=${status}`), refetchInterval: 15000,
  });
  const m = useMutation({
    mutationFn: () => api.post(`/api/monitoring/alerts/${ack!.id}/ack`, { note: note || undefined }),
    onSuccess: () => { notifyOk('Alert acknowledged'); setAck(null); setNote(''); qc.invalidateQueries({ queryKey: ['monitoring'] }); },
    onError: notifyError,
  });
  return (
    <Stack>
      <SegmentedControl w="fit-content" value={status} onChange={setStatus} data={[{ value: 'open', label: 'Open' }, { value: 'resolved', label: 'Resolved' }, { value: 'all', label: 'All' }]} />
      {isLoading ? <Loading /> : error || !data ? <ErrorAlert error={error} /> : data.alerts.length === 0
        ? <Alert color="green" variant="light">{status === 'open' ? 'No open alerts.' : 'No alerts.'}</Alert>
        : (
          <Table.ScrollContainer minWidth={800}>
            <Table verticalSpacing="sm">
              <Table.Thead><Table.Tr><Table.Th>Severity</Table.Th><Table.Th>Alert</Table.Th><Table.Th>First seen</Table.Th><Table.Th>Latest</Table.Th><Table.Th>Status</Table.Th><Table.Th /></Table.Tr></Table.Thead>
              <Table.Tbody>
                {data.alerts.map((a) => (
                  <Table.Tr key={a.id}>
                    <Table.Td><Badge color={SEV_COLOR[a.severity]} variant={a.status === 'open' ? 'filled' : 'light'}>{a.severity}</Badge></Table.Td>
                    <Table.Td maw={520}><Text size="sm" fw={500}>{a.title}</Text><Text size="xs" c="dimmed">{a.detail}</Text></Table.Td>
                    <Table.Td><Text size="sm">{dateTime(a.first_at)}</Text></Table.Td>
                    <Table.Td><Text size="sm">{dateTime(a.status === 'resolved' ? a.resolved_at : a.last_at)}</Text></Table.Td>
                    <Table.Td>
                      <Text size="sm">{a.status === 'resolved' ? `Resolved after ${duration(new Date(a.resolved_at!).getTime() - new Date(a.first_at).getTime())}` : a.acknowledged_at ? 'Acknowledged' : 'Open'}</Text>
                      {a.acknowledged_at && <Text size="xs" c="dimmed">by {a.acknowledged_by_name}{a.ack_note ? `: ${a.ack_note}` : ''}</Text>}
                    </Table.Td>
                    <Table.Td>{a.status === 'open' && !a.acknowledged_at && can('monitoring.manage') && <Button size="xs" variant="default" onClick={() => setAck(a)}>Acknowledge</Button>}</Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          </Table.ScrollContainer>
        )}
      <Modal opened={!!ack} onClose={() => setAck(null)} title="Acknowledge alert">
        <Stack>
          <Text size="sm">{ack?.title}</Text>
          <Text size="xs" c="dimmed">Acknowledging stops reminders. The alert stays open until the problem clears.</Text>
          <Textarea label="Note (optional)" placeholder="e.g. Investigating, logger being replaced" value={note} onChange={(e) => setNote(e.currentTarget.value)} maxLength={500} />
          <Group justify="flex-end"><Button variant="default" onClick={() => setAck(null)}>Cancel</Button><Button onClick={() => m.mutate()} loading={m.isPending}>Acknowledge</Button></Group>
        </Stack>
      </Modal>
    </Stack>
  );
}

/* ------------------------------------------------------------------ node logs */

function EventsTab({ nodes }: { nodes: { value: string; label: string }[] }) {
  const [f, setF] = useState({ nodeId: null as string | null, level: 'warn', q: '', callId: '' });
  const [applied, setApplied] = useState(f);
  const [open, setOpen] = useState<number | null>(null);
  const qs = new URLSearchParams(Object.entries({ ...applied, limit: '300' }).filter(([, v]) => v) as [string, string][]).toString();
  const { data, isLoading, error, refetch, isFetching } = useQuery({
    queryKey: ['monitoring', 'events', qs], queryFn: () => api.get<{ events: EventRow[] }>(`/api/monitoring/events?${qs}`), refetchInterval: 15000,
  });
  return (
    <Stack>
      <Group align="flex-end" wrap="wrap">
        <Select label="Node" clearable placeholder="All nodes" data={nodes} value={f.nodeId} onChange={(v) => setF({ ...f, nodeId: v })} w={220} searchable />
        <Select label="Level" allowDeselect={false} data={[{ value: 'error', label: 'Errors' }, { value: 'warn', label: 'Warnings and errors' }, { value: 'info', label: 'Everything captured' }]}
          value={f.level} onChange={(v) => setF({ ...f, level: v || 'warn' })} w={200} />
        <TextInput label="Text" placeholder="e.g. upload failed" value={f.q} onChange={(e) => setF({ ...f, q: e.currentTarget.value })} onKeyDown={(e) => e.key === 'Enter' && setApplied(f)} w={220} />
        <TextInput label="Call-ID or session" value={f.callId} onChange={(e) => setF({ ...f, callId: e.currentTarget.value })} onKeyDown={(e) => e.key === 'Enter' && setApplied(f)} w={260} />
        <Button leftSection={<IconSearch size={16} />} onClick={() => { setApplied(f); refetch(); }} loading={isFetching}>Search</Button>
      </Group>
      <Text size="xs" c="dimmed">Nodes send warnings and errors by default. Settings → Monitoring can capture everything. Newest first; click an entry for its details.</Text>
      {isLoading ? <Loading /> : error || !data ? <ErrorAlert error={error} /> : data.events.length === 0 ? <Alert variant="light">Nothing found.</Alert> : (
        <Table.ScrollContainer minWidth={800}>
          <Table highlightOnHover>
            <Table.Thead><Table.Tr><Table.Th>Time</Table.Th><Table.Th>Node</Table.Th><Table.Th>Level</Table.Th><Table.Th>Message</Table.Th><Table.Th>Call</Table.Th></Table.Tr></Table.Thead>
            <Table.Tbody>
              {data.events.map((e) => (
                <Fragment key={e.id}>
                  <Table.Tr style={{ cursor: 'pointer' }} onClick={() => setOpen(open === e.id ? null : e.id)}>
                    <Table.Td><Text size="sm" className="mono">{dateTime(e.at)}</Text></Table.Td>
                    <Table.Td><Text size="sm">{e.node_name}</Text></Table.Td>
                    <Table.Td><Badge size="sm" color={LEVEL_COLOR[e.level]} variant="light">{e.level}</Badge></Table.Td>
                    <Table.Td maw={520}><Text size="sm">{e.message}</Text></Table.Td>
                    <Table.Td><Text size="xs" className="mono" truncate maw={240}>{e.call_id || e.session_key || ''}</Text></Table.Td>
                  </Table.Tr>
                  {open === e.id && (
                    <Table.Tr><Table.Td colSpan={5}><Code block>{JSON.stringify(e.details, null, 2)}</Code></Table.Td></Table.Tr>
                  )}
                </Fragment>
              ))}
            </Table.Tbody>
          </Table>
        </Table.ScrollContainer>
      )}
    </Stack>
  );
}

/* ------------------------------------------------------------------ call trace */

interface Trace {
  query: string;
  recordings: { id: number; uuid: string; start_time: string; duration_ms: number; local_party: string | null; remote_party: string | null; sip_call_id: string | null;
    end_reason: string | null; end_reason_text?: string | null; quality_reason?: string | null; quality_flag: string | null; quality: { coveragePct: number; lateStartMs: number } | null; recorder_name: string | null; session_key: string | null }[];
  events: EventRow[];
  live: { node: string; key: string; startTime: string; localParty: string | null; remoteParty: string | null }[];
}

function TraceTab() {
  const [q, setQ] = useState('');
  const [run, setRun] = useState('');
  const { data, isFetching, error } = useQuery({
    queryKey: ['monitoring', 'trace', run], enabled: run.length >= 3, queryFn: () => api.get<Trace>(`/api/monitoring/trace?callId=${encodeURIComponent(run)}`),
  });
  return (
    <Stack>
      <Group align="flex-end">
        <TextInput label="Call-ID, logger session, recording id or UUID" w={420} value={q} onChange={(e) => setQ(e.currentTarget.value)} onKeyDown={(e) => e.key === 'Enter' && setRun(q.trim())} />
        <Button leftSection={<IconSearch size={16} />} onClick={() => setRun(q.trim())} loading={isFetching}>Trace</Button>
      </Group>
      {error && <ErrorAlert error={error} />}
      {data && (
        <>
          {data.live.length > 0 && <Alert color="blue" variant="light" title="Recording now">{data.live.map((l) => `${l.node}: ${l.localParty || '?'} ↔ ${l.remoteParty || '?'} since ${time(l.startTime)}`).join(' · ')}</Alert>}
          <Card withBorder>
            <Title order={6} mb="xs">Recordings ({data.recordings.length})</Title>
            {data.recordings.length === 0 ? <Text size="sm" c="dimmed">No recording found.</Text> : (
              <Table>
                <Table.Thead><Table.Tr><Table.Th>Start</Table.Th><Table.Th>Parties</Table.Th><Table.Th>Logger</Table.Th><Table.Th>Length</Table.Th><Table.Th>Audio</Table.Th><Table.Th>Ended</Table.Th></Table.Tr></Table.Thead>
                <Table.Tbody>
                  {data.recordings.map((r) => (
                    <Table.Tr key={r.id}>
                      <Table.Td><Anchor component={Link} to={`/recordings/${r.id}`} size="sm">{dateTime(r.start_time)}</Anchor></Table.Td>
                      <Table.Td><Text size="sm">{r.local_party || '?'} ↔ {r.remote_party || '?'}</Text></Table.Td>
                      <Table.Td><Text size="sm">{r.recorder_name || '—'}</Text><Text size="xs" c="dimmed" className="mono">{r.session_key}</Text></Table.Td>
                      <Table.Td><Text size="sm">{duration(r.duration_ms)}</Text></Table.Td>
                      <Table.Td>{r.quality_flag ? <Tooltip label={r.quality_reason || QUALITY_LABEL[r.quality_flag]} multiline maw={420} disabled={!r.quality_reason}><Badge size="sm" variant="light" color={r.quality_flag === 'ok' ? 'green' : r.quality_flag === 'no_audio' ? 'red' : 'orange'}>{QUALITY_LABEL[r.quality_flag]}{r.quality ? ` · ${r.quality.coveragePct}%` : ''}</Badge></Tooltip> : <Text size="sm" c="dimmed">—</Text>}</Table.Td>
                      <Table.Td><Tooltip label={r.end_reason_text || ''} disabled={!r.end_reason_text} multiline maw={360}><Text size="sm">{r.end_reason_text || r.end_reason || '—'}</Text></Tooltip></Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            )}
          </Card>
          <Card withBorder>
            <Title order={6} mb="xs">Node log entries ({data.events.length})</Title>
            {data.events.length === 0 ? <Text size="sm" c="dimmed">No captured log entries mention this call. Set Settings → Monitoring → Node logs to Everything to see each step.</Text> : (
              <Stack gap={4}>
                {data.events.map((e) => (
                  <Text key={e.id} size="sm"><span className="mono">{time(e.at)}</span> · <b>{e.node_name}</b> · <Badge size="xs" color={LEVEL_COLOR[e.level]} variant="light">{e.level}</Badge> {e.message}</Text>
                ))}
              </Stack>
            )}
          </Card>
        </>
      )}
    </Stack>
  );
}

/* ------------------------------------------------------------------ forwarding */

const EMPTY = {
  name: '', type: 'teams' as Channel['type'], enabled: true, minSeverity: 'warning', sendAlerts: true, sendLogsLevel: null as string | null, sendAudit: false,
  config: {} as Record<string, any>, secrets: {} as Record<string, string>,
};

function ChannelModal({ channel, onClose }: { channel: Channel | null | 'new'; onClose: () => void }) {
  const qc = useQueryClient();
  const editing = channel && channel !== 'new' ? channel : null;
  const [f, setF] = useState(() => (editing ? {
    name: editing.name, type: editing.type, enabled: editing.enabled, minSeverity: editing.minSeverity, sendAlerts: editing.sendAlerts,
    sendLogsLevel: editing.sendLogsLevel, sendAudit: editing.sendAudit, config: { ...editing.config }, secrets: {} as Record<string, string>,
  } : EMPTY));
  const cfg = (k: string, v: unknown) => setF({ ...f, config: { ...f.config, [k]: v } });
  const sec = (k: string, v: string) => setF({ ...f, secrets: { ...f.secrets, [k]: v } });
  const keep = (k: string) => (editing?.secretsSet[k] ? 'Stored — leave blank to keep' : undefined);
  const logsAllowed = f.type === 'webhook' || f.type === 'syslog';
  const m = useMutation({
    mutationFn: () => {
      const body = { ...f, sendLogsLevel: logsAllowed ? f.sendLogsLevel : null, sendAudit: logsAllowed ? f.sendAudit : false };
      return editing ? api.patch(`/api/monitoring/channels/${editing.id}`, body) : api.post('/api/monitoring/channels', body);
    },
    onSuccess: () => { notifyOk('Channel saved'); qc.invalidateQueries({ queryKey: ['monitoring', 'channels'] }); onClose(); },
  });
  return (
    <Modal opened onClose={onClose} title={editing ? `Edit ${editing.name}` : 'New forwarding channel'} size="lg">
      <Stack>
        <TextInput label="Name" required value={f.name} onChange={(e) => setF({ ...f, name: e.currentTarget.value })} placeholder="e.g. Ops Teams channel" />
        <Select label="Type" allowDeselect={false} disabled={!!editing} value={f.type} onChange={(v) => setF({ ...f, type: v as Channel['type'], config: {}, secrets: {} })}
          data={Object.entries(TYPE_LABEL).map(([value, label]) => ({ value, label }))} />
        {f.type === 'teams' && <PasswordInput label="Teams webhook URL" description="From a Teams Workflows 'Post to a channel when a webhook request is received' flow, or an incoming webhook." placeholder={keep('url')} value={f.secrets.url || ''} onChange={(e) => sec('url', e.currentTarget.value)} />}
        {f.type === 'webhook' && <>
          <PasswordInput label="Webhook URL (https)" placeholder={keep('url')} value={f.secrets.url || ''} onChange={(e) => sec('url', e.currentTarget.value)} />
          <PasswordInput label="Signing secret (optional)" description="Adds X-SIPRec-Signature: sha256=<HMAC of the body> so the receiver can verify it" placeholder={keep('signingSecret')} value={f.secrets.signingSecret || ''} onChange={(e) => sec('signingSecret', e.currentTarget.value)} />
        </>}
        {f.type === 'email' && <>
          <Group grow>
            <TextInput label="SMTP server" value={f.config.host || ''} onChange={(e) => cfg('host', e.currentTarget.value)} />
            <NumberInput label="Port" value={f.config.port || ''} onChange={(v) => cfg('port', v)} placeholder={f.config.secure ? '465' : '587'} />
          </Group>
          <Switch label="Use TLS from the start (port 465)" checked={!!f.config.secure} onChange={(e) => cfg('secure', e.currentTarget.checked)} />
          <Group grow>
            <TextInput label="Username (optional)" value={f.config.username || ''} onChange={(e) => cfg('username', e.currentTarget.value)} />
            <PasswordInput label="Password" placeholder={keep('password')} value={f.secrets.password || ''} onChange={(e) => sec('password', e.currentTarget.value)} />
          </Group>
          <TextInput label="From" placeholder="recording-alerts@example.com" value={f.config.from || ''} onChange={(e) => cfg('from', e.currentTarget.value)} />
          <TagsInput label="To" description="Press Enter after each address" value={Array.isArray(f.config.to) ? f.config.to : []} onChange={(v) => cfg('to', v)} />
        </>}
        {f.type === 'syslog' && <>
          <Group grow>
            <TextInput label="Syslog server" value={f.config.host || ''} onChange={(e) => cfg('host', e.currentTarget.value)} />
            <Select label="Protocol" allowDeselect={false} value={f.config.protocol || 'udp'} onChange={(v) => cfg('protocol', v)} data={[{ value: 'udp', label: 'UDP' }, { value: 'tcp', label: 'TCP' }, { value: 'tls', label: 'TLS' }]} />
            <NumberInput label="Port" value={f.config.port || ''} onChange={(v) => cfg('port', v)} placeholder={f.config.protocol === 'tls' ? '6514' : '514'} />
          </Group>
          <NumberInput label="Facility" description="16 = local0 … 23 = local7" min={0} max={23} value={f.config.facility ?? 16} onChange={(v) => cfg('facility', v)} />
          {f.config.protocol === 'tls' && <Switch label="Verify the server's certificate" checked={f.config.verifyTls !== false} onChange={(e) => cfg('verifyTls', e.currentTarget.checked)} />}
        </>}
        <Select label="Alerts to send" allowDeselect={false} value={f.sendAlerts ? f.minSeverity : 'none'}
          onChange={(v) => setF({ ...f, sendAlerts: v !== 'none', minSeverity: v === 'none' ? f.minSeverity : v! })}
          data={[{ value: 'critical', label: 'Critical only' }, { value: 'warning', label: 'Warnings and critical' }, { value: 'info', label: 'All alerts' }, { value: 'none', label: 'None' }]} />
        {logsAllowed && <>
          <Select label="Node logs to forward" allowDeselect={false} value={f.sendLogsLevel || 'none'} onChange={(v) => setF({ ...f, sendLogsLevel: v === 'none' ? null : v })}
            data={[{ value: 'none', label: 'None' }, { value: 'error', label: 'Errors' }, { value: 'warn', label: 'Warnings and errors' }, { value: 'info', label: 'Everything captured' }]} />
          <Switch label="Forward the audit log (every user action and archive event)" checked={f.sendAudit} onChange={(e) => setF({ ...f, sendAudit: e.currentTarget.checked })} />
        </>}
        <Switch label="Enabled" checked={f.enabled} onChange={(e) => setF({ ...f, enabled: e.currentTarget.checked })} />
        <Text size="xs" c="dimmed">A new channel starts from now; it does not replay older alerts or logs. If the destination is down, items are held and sent when it recovers.</Text>
        {m.error && <Alert color="red">{(m.error as Error).message}</Alert>}
        <Group justify="flex-end"><Button variant="default" onClick={onClose}>Cancel</Button><Button onClick={() => m.mutate()} loading={m.isPending} disabled={!f.name.trim()}>Save</Button></Group>
      </Stack>
    </Modal>
  );
}

function ForwardingTab() {
  const { can } = useAuth();
  const qc = useQueryClient();
  const manage = can('monitoring.manage');
  const [edit, setEdit] = useState<Channel | null | 'new'>(null);
  const { data, isLoading, error } = useQuery({ queryKey: ['monitoring', 'channels'], queryFn: () => api.get<{ channels: Channel[] }>('/api/monitoring/channels'), refetchInterval: 15000 });
  const test = useMutation({ mutationFn: (id: number) => api.post(`/api/monitoring/channels/${id}/test`), onSuccess: () => notifyOk('Test message sent'), onError: notifyError });
  const del = useMutation({ mutationFn: (id: number) => api.del(`/api/monitoring/channels/${id}`), onSuccess: () => { notifyOk('Channel deleted'); qc.invalidateQueries({ queryKey: ['monitoring', 'channels'] }); }, onError: notifyError });
  if (isLoading) return <Loading />;
  if (error || !data) return <ErrorAlert error={error} />;
  return (
    <Stack>
      <Group justify="space-between">
        <Text size="sm" c="dimmed" maw={760}>Alerts go to email and Teams. Webhooks and syslog can also carry every node's logs and the audit log to a SIEM or monitoring system. Each channel keeps its own place in each stream and catches up after an outage.</Text>
        {manage && <Button leftSection={<IconPlus size={16} />} onClick={() => setEdit('new')}>New channel</Button>}
      </Group>
      {data.channels.length === 0 ? <Alert variant="light">No forwarding channels yet. Alerts are shown here and on the dashboard only.</Alert> : (
        <SimpleGrid cols={{ base: 1, md: 2 }}>
          {data.channels.map((c) => (
            <Card withBorder key={c.id}>
              <Group justify="space-between" align="flex-start">
                <div>
                  <Group gap="xs"><Text fw={600}>{c.name}</Text><Badge variant="light">{TYPE_LABEL[c.type]}</Badge>{!c.enabled && <Badge color="gray">disabled</Badge>}</Group>
                  <Text size="sm" c="dimmed">
                    {c.sendAlerts ? `Alerts: ${c.minSeverity === 'info' ? 'all' : c.minSeverity === 'warning' ? 'warnings and critical' : 'critical only'}` : 'No alerts'}
                    {c.sendLogsLevel ? ` · logs: ${c.sendLogsLevel === 'info' ? 'everything' : c.sendLogsLevel === 'warn' ? 'warnings and errors' : 'errors'}` : ''}
                    {c.sendAudit ? ' · audit log' : ''}
                  </Text>
                  <Text size="xs" c="dimmed" className="mono">
                    {c.type === 'email' ? `${c.config.host}:${c.config.port} → ${(c.config.to || []).join(', ')}` : c.type === 'syslog' ? `${(c.config.protocol || 'udp').toUpperCase()} ${c.config.host}:${c.config.port}` : 'URL stored securely'}
                  </Text>
                </div>
                {manage && <Group gap={4}>
                  <Tooltip label="Send a test message"><ActionIcon variant="subtle" onClick={() => test.mutate(c.id)} loading={test.isPending && test.variables === c.id} aria-label="Test"><IconSend size={16} /></ActionIcon></Tooltip>
                  <Button size="xs" variant="default" onClick={() => setEdit(c)}>Edit</Button>
                  <Tooltip label="Delete"><ActionIcon variant="subtle" color="red" onClick={() => { if (window.confirm(`Delete ${c.name}?`)) del.mutate(c.id); }} aria-label="Delete"><IconTrash size={16} /></ActionIcon></Tooltip>
                </Group>}
              </Group>
              <Text size="xs" mt="xs" c={c.failures ? 'red' : 'dimmed'}>
                {c.failures ? `Failing (${c.failures} in a row) since ${dateTime(c.lastErrorAt)}: ${c.lastError}` : c.lastOkAt ? `Last delivered ${dateTime(c.lastOkAt)}` : 'Nothing delivered yet'}
              </Text>
            </Card>
          ))}
        </SimpleGrid>
      )}
      {edit && <ChannelModal channel={edit} onClose={() => setEdit(null)} />}
    </Stack>
  );
}

/* ------------------------------------------------------------------ page */

export function HealthPage() {
  const [tab, setTab] = useState<string | null>('overview');
  const { data } = useQuery({ queryKey: ['monitoring', 'overview'], queryFn: () => api.get<Overview>('/api/monitoring/overview'), refetchInterval: 10000 });
  const open = data ? data.alerts.critical + data.alerts.warning : 0;
  const nodes = (data?.nodes || []).map((n) => ({ value: String(n.id), label: `${n.name} (${ROLE_LABEL[n.role]})` }));
  return (
    <>
      <PageHeader title="Estate health" description="Every site, recording group, logger, router and import server in one view: alerts, call quality, node logs and where alerts are forwarded." />
      {data && data.alerts.critical > 0 && (
        <Alert color="red" icon={<IconAlertTriangle size={18} />} mb="md" title={`${data.alerts.critical} critical alert(s) not yet acknowledged`}>
          Calls may not be recorded. See the Alerts tab.
        </Alert>
      )}
      <Tabs value={tab} onChange={setTab}>
        <Tabs.List mb="md">
          <Tabs.Tab value="overview">Overview</Tabs.Tab>
          <Tabs.Tab value="alerts" rightSection={open ? <Badge size="xs" color={data!.alerts.critical ? 'red' : 'orange'} circle>{open}</Badge> : null}>Alerts</Tabs.Tab>
          <Tabs.Tab value="events">Node logs</Tabs.Tab>
          <Tabs.Tab value="trace">Call trace</Tabs.Tab>
          <Tabs.Tab value="forwarding">Forwarding</Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="overview"><OverviewTab onAlerts={() => setTab('alerts')} /></Tabs.Panel>
        <Tabs.Panel value="alerts">{tab === 'alerts' && <AlertsTab />}</Tabs.Panel>
        <Tabs.Panel value="events">{tab === 'events' && <EventsTab nodes={nodes} />}</Tabs.Panel>
        <Tabs.Panel value="trace">{tab === 'trace' && <TraceTab />}</Tabs.Panel>
        <Tabs.Panel value="forwarding">{tab === 'forwarding' && <ForwardingTab />}</Tabs.Panel>
      </Tabs>
    </>
  );
}
