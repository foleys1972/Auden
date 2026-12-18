import {
  ActionIcon, Alert, Anchor, Badge, Button, Card, Checkbox, FileInput, Group, Menu, Modal, MultiSelect, NumberInput, Select, Stack, Table, Text, TextInput, Textarea, Title, Tooltip,
} from '@mantine/core';
import { DateTimePicker } from '@mantine/dates';
import { modals } from '@mantine/modals';
import { IconAlertTriangle, IconDots, IconPlus, IconRefresh, IconTool, IconUpload } from '@tabler/icons-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { api, ApiError } from '../api';
import { ErrorAlert, Loading, OrgUnitSelect, PageHeader, notifyError, notifyOk } from '../components/common';
import { TopologyGraph, type GraphLane } from '../components/TopologyGraph';
import { bytes, dateTime } from '../format';
import { useAuth } from '../auth';

interface Node {
  id: number; name: string; role: 'logger' | 'router' | 'importer' | 'oversight' | 'transcriber' | 'reviewer'; group_id: number | null; enabled: boolean; mode: 'active' | 'draining' | 'maintenance';
  mode_reason: string | null; mode_set_at: string | null; mode_set_by_name: string | null; max_sessions: number; last_seen_at: string | null;
  status: { sipAddress?: string; spoolBytes?: number; placedCalls?: number; version?: string; appVersion?: string; upgradeAgentVersion?: number; startedAt?: string; actualMode?: string; hostname?: string | null; address?: string; sipListening?: string };
  imports?: { id: number; name: string; type: string; enabled: boolean; status: string; detail: string | null; lastSeenAt: string | null }[];
  online: boolean; activeCalls: number; spoolSessions: number; eligible: boolean;
  callLimit?: number; limitSource?: 'pool' | 'logger' | 'ports';
  /** draining with "move calls": routers move its SIPREC calls to other loggers */
  drain_move?: boolean;
  restartStatus?: 'pending' | 'delivered' | null;
  /** routers: shared (every integration) or dedicated to the integrations listed */
  allocation?: 'shared' | 'dedicated';
  integrations?: { id: number; name: string | null }[];
}
interface GroupRow {
  id: number; name: string; org_unit_id: number; org_unit_name: string; redundancy: 'n_plus_1' | '2n'; min_active_loggers: number; max_calls_per_logger: number | null; capacity: number;
  sources: { integration_id: number; name: string; type: string; routers?: { id: number; name: string; inService: boolean }[] | null; noRouter?: boolean }[]; loggers: Node[]; inService: number; health: 'ok' | 'reduced' | 'down';
}
interface Server { id: number; integration_id: number; integration_name: string; integration_type: string; name: string; address: string; enabled: boolean; status: string; status_detail: string | null; mode: 'active' | 'maintenance'; mode_reason: string | null }
interface Window { id: number; target_type: 'recorder' | 'endpoint'; target_id: number; starts_at: string; ends_at: string; reason: string; status: string; created_by_name: string | null }
interface Colocation { host: string; kind: 'router-with-logger' | 'routers-together'; routers: string[]; loggers: string[]; message: string }
interface Topology { groups: GroupRow[]; routers: Node[]; importers: Node[]; oversight?: Node[]; colocation: Colocation[]; portWarnings?: { id: number; name: string; message: string }[]; pendingSources?: { groupId: number; integrationId: number; name: string; match: string; blockers: string[] }[]; ungroupedLoggers: Node[]; servers: Server[]; windows: Window[]; sourceIntegrations: { id: number; name: string; type: string }[] }
interface Impact { warnings: string[]; blocking: boolean; eligibleAfter: number | null; capacityAfter: number | null }
interface UpgradePackage { id: number; version: string; file_name: string; sha256: string; size_bytes: number; uploaded_at: string; uploaded_by_name: string | null }
interface UpgradeRequest { id: number; recorder_id: number; recorder_name: string; package_id: number; version: string; reason: string; status: 'pending' | 'delivered' | 'installing' | 'completed' | 'failed' | 'cancelled'; requested_at: string; completed_at: string | null; error: string | null }

const MODE_COLOR: Record<string, string> = { active: 'green', draining: 'orange', maintenance: 'gray' };
const HEALTH: Record<string, { color: string; label: string }> = { ok: { color: 'green', label: 'Full redundancy' }, reduced: { color: 'orange', label: 'Reduced' }, down: { color: 'red', label: 'NOT RECORDING' } };
const TYPE_LABEL: Record<string, string> = {
  sip: 'SIPREC', bt_siprec: 'BT SIPREC', bt_vrcommand: 'IPTrade recorder API', cisco_cucm: 'Cisco BiB', zoom: 'Zoom', ms_teams: 'Microsoft Teams', genesys_cloud: 'Genesys Cloud',
  bloomberg: 'Bloomberg', mobile: 'Mobile', bt_wba: 'BT WBA', ipc_unigy: 'IPC Unigy', speakerbus: 'Speakerbus',
};
const typeLabel = (t: string) => TYPE_LABEL[t] || t;
/** Sources maintained on their own system (PBX, SBC, turret, CUCM): this console does not put them in maintenance. */
const ownSystem = (t: string) => t === 'cisco_cucm' || t === 'sip' || t === 'bt_siprec' || t === 'bt_vrcommand';
const ownSystemName = (t: string) => (t === 'cisco_cucm' ? 'CUCM' : t === 'bt_siprec' || t === 'bt_vrcommand' ? 'the BT turret system' : 'the PBX');

/** One integration as the console knows its recording path. */
interface IntegrationPath {
  id: number; name: string; type: string;
  kind: 'recorded' | 'imported' | 'metadata';
  servers: Server[];
  group: GroupRow | null;
  importer: Node | null;
}

function NodeState({ n, upgrade }: { n: Node; upgrade?: UpgradeRequest }) {
  return (
    <Group gap={4}>
      <Badge color={MODE_COLOR[n.mode]} variant={n.mode === 'active' ? 'light' : 'filled'}>{n.mode === 'active' ? 'in service' : n.mode}</Badge>
      {!n.online && <Badge color="red" variant="light">offline</Badge>}
      {n.restartStatus && <Badge color="orange" variant="light">{n.restartStatus === 'delivered' ? 'restarting' : 'restart queued'}</Badge>}
      {upgrade && <Tooltip label={upgrade.error || `Release ${upgrade.version}`}>
        <Badge color={upgrade.status === 'completed' ? 'green' : upgrade.status === 'failed' ? 'red' : 'orange'} variant="light">
          Upgrade {upgrade.status} · {upgrade.version}
        </Badge>
      </Tooltip>}
      {n.mode === 'draining' && n.role === 'logger' && <Text size="xs" c="dimmed">{n.activeCalls} call(s){n.drain_move && n.activeCalls > 0 ? ' being moved to other loggers' : ''}, {n.spoolSessions} to upload</Text>}
      {n.mode === 'draining' && n.role === 'importer' && <Text size="xs" c="dimmed">{n.activeCalls} import pass(es) finishing, {n.spoolSessions} to upload</Text>}
    </Group>
  );
}

function RestartModal({ node, onClose }: { node: Node; onClose: () => void }) {
  const qc = useQueryClient();
  const [reason, setReason] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [confirmImpact, setConfirmImpact] = useState(false);
  const [serverBlocked, setServerBlocked] = useState(false);
  const [serverImpactMessage, setServerImpactMessage] = useState('');
  const impact = useQuery({
    queryKey: ['impact', node.id, 'draining', true],
    queryFn: () => api.get<Impact>(`/api/recorders/${node.id}/impact?mode=draining&moveCalls=true`),
  });
  const restart = useMutation({
    mutationFn: () => api.post<{ status: string }>(`/api/recorders/${node.id}/restart`, { reason, confirm, confirmImpact }),
    onSuccess: () => {
      notifyOk(`Restart queued for ${node.name}; it will restart after calls and uploads finish`);
      qc.invalidateQueries({ queryKey: ['topology'] });
      onClose();
    },
    onError: (err) => {
      if (err instanceof ApiError && err.code === 'RESTART_IMPACT_CONFIRMATION_REQUIRED') {
        setServerBlocked(true);
        setServerImpactMessage(err.message);
      }
    },
  });
  const blocked = !!impact.data?.blocking || serverBlocked;
  const warnings = serverImpactMessage ? [serverImpactMessage] : impact.data?.warnings || [];
  return (
    <Modal opened onClose={onClose} title={`Restart ${node.name}`} size="lg">
      <Stack>
        <Alert color="orange" title="The logger will be drained before restarting">
          The console stops new calls, asks routers to move eligible calls in progress, and waits for active calls and spool uploads to finish. It then restarts the logger service. It will remain in maintenance after restarting; return it to service when ready. The host service manager must be configured to restart the node after it exits.
        </Alert>
        <Text size="sm">Currently {node.activeCalls} active call(s) and {node.spoolSessions} spool session(s).</Text>
        {impact.isLoading ? <Loading /> : warnings.length > 0 && (
          <Alert color={blocked ? 'red' : 'blue'} icon={blocked ? <IconAlertTriangle size={18} /> : undefined} title={blocked ? 'This will affect recording' : 'Drain impact'}>
            <Stack gap={4}>{warnings.map((w, i) => <Text key={i} size="sm">{w}</Text>)}</Stack>
          </Alert>
        )}
        {blocked && <Checkbox label="I understand the recording impact and want to continue" checked={confirmImpact} onChange={(e) => setConfirmImpact(e.currentTarget.checked)} />}
        <Textarea label="Reason" required autosize value={reason} onChange={(e) => setReason(e.currentTarget.value)} placeholder="e.g. Recovering an unresponsive logger, CHG-1234" />
        <Checkbox label="I understand this will drain and restart the logger" checked={confirm} onChange={(e) => setConfirm(e.currentTarget.checked)} />
        {restart.error && <Alert color="red">{(restart.error as Error).message}</Alert>}
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>Cancel</Button>
          <Button color="red" leftSection={<IconRefresh size={14} />} onClick={() => restart.mutate()} loading={restart.isPending}
            disabled={!node.online || !reason.trim() || !confirm || (blocked && !confirmImpact) || impact.isLoading}>Queue restart</Button>
        </Group>
      </Stack>
    </Modal>
  );
}

function UpgradeModal({ node, packages, onClose }: { node: Node; packages: UpgradePackage[]; onClose: () => void }) {
  const qc = useQueryClient();
  const [packageId, setPackageId] = useState<string | null>(packages[0] ? String(packages[0].id) : null);
  const [reason, setReason] = useState('');
  const [confirm, setConfirm] = useState(false);
  useEffect(() => {
    if (!packageId && packages[0]) setPackageId(String(packages[0].id));
  }, [packageId, packages]);
  const selected = packages.find((p) => String(p.id) === packageId);
  const mutation = useMutation({
    mutationFn: () => api.post<{ status: string }>('/api/upgrades/requests', {
      recorderId: node.id, packageId: Number(packageId), reason,
    }),
    onSuccess: () => {
      notifyOk(`Upgrade queued for ${node.name}; recording continues on the remaining loggers`);
      qc.invalidateQueries({ queryKey: ['topology'] });
      qc.invalidateQueries({ queryKey: ['upgrades', 'requests'] });
      onClose();
    },
  });
  return (
    <Modal opened onClose={onClose} title={`Upgrade ${node.name}`} size="lg">
      <Stack>
        <Alert color="blue" title="Rolling upgrade; one logger at a time">
          The logger stops receiving new calls, SIPREC calls are moved where supported, and the installer waits for remaining calls and spool uploads. Cisco BiB calls finish on this logger. The console only queues the package after the logger is empty and remaining capacity and router coverage are verified; it returns to service after the new version reports healthy.
        </Alert>
        <Select label="Release" data={packages.map((p) => ({ value: String(p.id), label: `${p.version} · ${bytes(p.size_bytes)}` }))}
          value={packageId} onChange={setPackageId} required />
        <Textarea label="Reason / change reference" required autosize value={reason} onChange={(e) => setReason(e.currentTarget.value)}
          placeholder="e.g. Security update, CHG-1234" />
        <Checkbox label="I understand this logger will be drained before installation" checked={confirm}
          onChange={(e) => setConfirm(e.currentTarget.checked)} />
        {mutation.error && <Alert color="red">{(mutation.error as Error).message}</Alert>}
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>Cancel</Button>
          <Button leftSection={<IconUpload size={14} />} onClick={() => mutation.mutate()} loading={mutation.isPending}
            disabled={!selected || !reason.trim() || !confirm}>Upgrade</Button>
        </Group>
      </Stack>
    </Modal>
  );
}

/** Drain or return to service, showing the impact first; unsafe drains need an explicit acknowledgement. */
function ModeModal({ node, to, onClose }: { node: Node; to: 'draining' | 'active'; onClose: () => void }) {
  const qc = useQueryClient();
  const [reason, setReason] = useState('');
  const [ack, setAck] = useState(false);
  // a logger can hand its calls in progress to other loggers instead of waiting for them to end (trading lines stay up all day)
  const canMove = to === 'draining' && node.role === 'logger';
  const [moveCalls, setMoveCalls] = useState(true);
  const move = canMove && moveCalls;
  const imp = useQuery({ queryKey: ['impact', node.id, to, move], queryFn: () => api.get<Impact>(`/api/recorders/${node.id}/impact?mode=${to}&moveCalls=${move}`) });
  const m = useMutation({
    mutationFn: () => api.post(`/api/recorders/${node.id}/mode`, { mode: to, reason, confirm: ack, moveCalls: move }),
    onSuccess: () => { notifyOk(to === 'draining' ? `${node.name} draining — no new calls${move ? ', calls in progress being moved' : ''}` : `${node.name} back in service`); qc.invalidateQueries({ queryKey: ['topology'] }); onClose(); },
  });
  // already draining without moving: offer to start moving its calls now
  const startMove = useMutation({
    mutationFn: () => api.post(`/api/recorders/${node.id}/mode`, { mode: 'draining', moveCalls: true }),
    onSuccess: () => { notifyOk(`Moving ${node.name}'s calls to other loggers`); qc.invalidateQueries({ queryKey: ['topology'] }); onClose(); },
  });
  const blocking = imp.data?.blocking;
  return (
    <Modal opened onClose={onClose} title={to === 'draining' ? `Drain ${node.name}` : `Return ${node.name} to service`} size="lg">
      <Stack>
        {to === 'draining' && (
          <Text size="sm">{node.role === 'router'
            ? 'The router answers SIP keepalives with 503 so the SBCs and CUCM use the other router, and it closes IPTrade control sessions so those turrets use the other router. It is ready for maintenance once those sessions are closed.'
            : node.role === 'importer'
            ? 'The import server starts no new import passes. A pass already running stops at its next step and its spool keeps uploading; it moves to maintenance automatically when both are done. It resumes from its saved position when returned to service.'
            : node.role === 'oversight' || node.role === 'transcriber'
            ? 'Auden Oversight stops reading calls for review and takes no new transcription jobs. A call it is already transcribing is finished and posted back; it moves to maintenance automatically when that work is done. Calls are still archived and can be searched. Their transcripts are added when it is back.'
            : node.role === 'reviewer'
            ? 'Auden Oversight stops reading calls from this console. Recording, transcription and the archive are not affected.'
            : 'The logger receives no new calls. Routers stop placing SIPREC calls on it, and a new IPTrade control session is closed so the turret uses the next recorder in its list. Its spool keeps uploading; it moves to maintenance automatically when it holds no calls and its spool is empty.'}</Text>
        )}
        {canMove && (
          <Checkbox checked={moveCalls} onChange={(e) => setMoveCalls(e.currentTarget.checked)}
            label="Move calls in progress to other loggers now"
            description="SIPREC calls are handed to another logger by the routers, and this logger keeps recording until the source has switched. IPTrade calls are released by closing the control session: the turret continues the call through its next recorder, and the part recorded here is kept. Cisco BiB calls cannot be moved and finish here. Off: calls in progress finish here, which can take all day on open lines. A turret using this logger only as a reserve is disconnected either way." />
        )}
        {to === 'active' && node.role === 'logger' && node.mode === 'draining' && !node.drain_move && node.activeCalls > 0 && (
          <Alert color="blue" title="Still draining">
            <Text size="sm">{node.activeCalls} call(s) are still recording here. Instead of returning it to service you can move them on, so the drain finishes now. SIPREC calls are handed on by the routers. IPTrade calls are released by closing the control session, and the turret continues them through its next recorder.</Text>
            <Button mt="xs" size="xs" variant="light" onClick={() => startMove.mutate()} loading={startMove.isPending}>Move its calls to other loggers</Button>
          </Alert>
        )}
        {imp.isLoading ? <Loading /> : imp.data && imp.data.warnings.length > 0 && (
          <Alert color={blocking ? 'red' : 'blue'} icon={blocking ? <IconAlertTriangle size={18} /> : undefined} title={blocking ? 'This will affect recording' : 'Impact'}>
            <Stack gap={4}>{imp.data.warnings.map((w, i) => <Text key={i} size="sm">{w}</Text>)}</Stack>
          </Alert>
        )}
        {to === 'draining' && <Textarea label="Reason" required autosize value={reason} onChange={(e) => setReason(e.currentTarget.value)} placeholder="e.g. Windows patching, change CHG-1234" />}
        {blocking && <Checkbox label="I understand and want to drain it anyway (recorded in the audit log)" checked={ack} onChange={(e) => setAck(e.currentTarget.checked)} />}
        {m.error && <Alert color="red">{(m.error as Error).message}</Alert>}
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>Cancel</Button>
          <Button color={to === 'draining' ? (blocking ? 'red' : 'orange') : 'green'} onClick={() => m.mutate()} loading={m.isPending}
            disabled={(to === 'draining' && !reason.trim()) || (blocking && !ack)}>{to === 'draining' ? 'Drain' : 'Return to service'}</Button>
        </Group>
      </Stack>
    </Modal>
  );
}

function ServerModeModal({ server, onClose }: { server: Server; onClose: () => void }) {
  const qc = useQueryClient();
  const to = server.mode === 'active' ? 'maintenance' : 'active';
  const [reason, setReason] = useState('');
  const m = useMutation({
    mutationFn: () => api.post<{ warning: string | null }>(`/api/integration-servers/${server.id}/mode`, { mode: to, reason }),
    onSuccess: (r) => { notifyOk(r.warning || (to === 'maintenance' ? `${server.name} in maintenance` : `${server.name} back in service`)); qc.invalidateQueries({ queryKey: ['topology'] }); onClose(); },
  });
  return (
    <Modal opened onClose={onClose} title={to === 'maintenance' ? `Put ${server.name} (${server.integration_name}) in maintenance` : `Return ${server.name} to service`}>
      <Stack>
        <Text size="sm">{to === 'maintenance'
          ? 'Connectors stop using this server and fail over to the rest of the pool. Its silence or downtime is not alarmed during maintenance.'
          : 'This server is in service again, and connectors may use it.'}</Text>
        {to === 'maintenance' && <Textarea label="Reason" required autosize value={reason} onChange={(e) => setReason(e.currentTarget.value)} />}
        {m.error && <Alert color="red">{(m.error as Error).message}</Alert>}
        <Group justify="flex-end"><Button variant="default" onClick={onClose}>Cancel</Button>
          <Button onClick={() => m.mutate()} loading={m.isPending} disabled={to === 'maintenance' && !reason.trim()}>{to === 'maintenance' ? 'Put in maintenance' : 'Return to service'}</Button></Group>
      </Stack>
    </Modal>
  );
}

function WindowModal({ target, onClose }: { target: { type: 'recorder' | 'endpoint'; id: number; name: string }; onClose: () => void }) {
  const qc = useQueryClient();
  const [start, setStart] = useState<Date | null>(null);
  const [end, setEnd] = useState<Date | null>(null);
  const [reason, setReason] = useState('');
  const m = useMutation({
    mutationFn: () => api.post('/api/maintenance-windows', { targetType: target.type, targetId: target.id, startsAt: start?.toISOString(), endsAt: end?.toISOString(), reason }),
    onSuccess: () => { notifyOk('Maintenance window scheduled'); qc.invalidateQueries({ queryKey: ['topology'] }); onClose(); },
  });
  return (
    <Modal opened onClose={onClose} title={`Schedule maintenance for ${target.name}`}>
      <Stack>
        <Text size="sm" c="dimmed">At the start the server is drained (or put in maintenance); at the end it returns to service if it is online and healthy.</Text>
        <DateTimePicker label="Starts" required value={start} onChange={setStart} minDate={new Date()} />
        <DateTimePicker label="Ends" required value={end} onChange={setEnd} minDate={start || new Date()} />
        <Textarea label="Reason / change reference" required autosize value={reason} onChange={(e) => setReason(e.currentTarget.value)} />
        {m.error && <Alert color="red">{(m.error as Error).message}</Alert>}
        <Group justify="flex-end"><Button variant="default" onClick={onClose}>Cancel</Button><Button onClick={() => m.mutate()} loading={m.isPending} disabled={!start || !end || !reason.trim()}>Schedule</Button></Group>
      </Stack>
    </Modal>
  );
}

function GroupModal({ group, topo, onClose }: { group?: GroupRow; topo: Topology; onClose: () => void }) {
  const qc = useQueryClient();
  const [f, setF] = useState({
    name: group?.name || '', orgUnitId: group ? String(group.org_unit_id) : null as string | null, redundancy: group?.redundancy || 'n_plus_1',
    minActiveLoggers: group?.min_active_loggers ?? 1, maxCallsPerLogger: (group?.max_calls_per_logger ?? '') as number | string, integrationIds: (group?.sources || []).map((s) => String(s.integration_id)),
  });
  const typeOf = (i: string) => topo.sourceIntegrations.find((x) => String(x.id) === i)?.type;
  const hasBib = f.integrationIds.some((i) => typeOf(i) === 'cisco_cucm');
  const hasVrc = f.integrationIds.some((i) => typeOf(i) === 'bt_vrcommand');
  const m = useMutation({
    mutationFn: () => {
      const body = { ...f, orgUnitId: Number(f.orgUnitId), integrationIds: f.integrationIds.map(Number), maxCallsPerLogger: f.maxCallsPerLogger === '' ? null : Number(f.maxCallsPerLogger) };
      return group ? api.patch(`/api/recording-groups/${group.id}`, body) : api.post('/api/recording-groups', body);
    },
    onSuccess: () => { notifyOk('Recording group saved'); qc.invalidateQueries({ queryKey: ['topology'] }); onClose(); },
  });
  return (
    <Modal opened onClose={onClose} title={group ? `Edit ${group.name}` : 'New recording group'} size="lg">
      <Stack>
        <TextInput label="Name" required value={f.name} onChange={(e) => setF({ ...f, name: e.currentTarget.value })} placeholder="e.g. London trading floor" />
        <OrgUnitSelect label="Site" required value={f.orgUnitId} onChange={(v) => setF({ ...f, orgUnitId: v })} allowDeselect={false} />
        <MultiSelect label="Sources recorded by this group" description="SBCs (SIPREC), CUCM clusters (Built-in-Bridge) and IPTrade recorder-API integrations. SIPREC and Cisco addresses decide which group a call belongs to. A recorder-API turret connects to a router, which chooses a logger in this group."
          data={topo.sourceIntegrations.map((i) => ({ value: String(i.id), label: `${i.name} (${typeLabel(i.type)})` }))}
          value={f.integrationIds} onChange={(v) => setF({ ...f, integrationIds: v, redundancy: v.some((i) => { const t = topo.sourceIntegrations.find((x) => String(x.id) === i)?.type; return t === 'cisco_cucm' || t === 'bt_vrcommand'; }) ? 'n_plus_1' : f.redundancy })} />
        <Select label="Redundancy" allowDeselect={false} value={f.redundancy} onChange={(v) => setF({ ...f, redundancy: v as 'n_plus_1' | '2n' })}
          data={[{ value: 'n_plus_1', label: 'N+1 — one recording per call, spare logger capacity' }, { value: '2n', label: '2N — every call recorded on two loggers', disabled: hasBib || hasVrc }]}
          description={hasBib ? '2N is not possible with Cisco Built-in-Bridge: CUCM sends one recording copy per call.' : hasVrc ? '2N is not possible with the IPTrade recorder API: the turret sends the audio to one logger, chosen by a router. The router in the other data centre is the backup.' : undefined} />
        <NumberInput label="Minimum loggers in service" description="Draining below this needs explicit confirmation" min={0} max={100} value={f.minActiveLoggers} onChange={(v) => setF({ ...f, minActiveLoggers: Number(v) || 0 })} />
        <NumberInput label="Calls per logger" placeholder="No pool limit: each logger's own limit applies" min={1} max={10000} allowDecimal={false}
          description="The most calls routers place on each logger in this group. A logger's own lower limit, or a port range that holds fewer calls, still applies. Each call uses four audio ports."
          value={f.maxCallsPerLogger} onChange={(v) => setF({ ...f, maxCallsPerLogger: v === '' ? '' : Number(v) })} />
        {m.error && <Alert color="red">{(m.error as Error).message}</Alert>}
        <Group justify="flex-end"><Button variant="default" onClick={onClose}>Cancel</Button><Button onClick={() => m.mutate()} loading={m.isPending} disabled={!f.name.trim() || !f.orgUnitId}>Save</Button></Group>
      </Stack>
    </Modal>
  );
}

function Stage({ step, title, hint, children }: { step: string; title: string; hint?: string; children: ReactNode }) {
  return (
    <Stack gap={6} pl="sm" style={{ borderLeft: '2px solid var(--mantine-color-default-border)' }}>
      <Group gap="xs" wrap="nowrap">
        <Badge variant="filled" color="gray" size="sm">{step}</Badge>
        <Text size="sm" fw={600}>{title}</Text>
      </Group>
      {hint && <Text size="xs" c="dimmed">{hint}</Text>}
      {children}
    </Stack>
  );
}

function ServerRows({ servers, onMaintain, onWindow }: { servers: Server[]; onMaintain: (s: Server) => void; onWindow: (s: Server) => void }) {
  if (servers.length === 0) return <Text size="sm" c="dimmed">No servers configured. Add them on the integration.</Text>;
  return (
    <Table.ScrollContainer minWidth={560}>
      <Table>
        <Table.Thead><Table.Tr><Table.Th>Server</Table.Th><Table.Th>Mode</Table.Th><Table.Th>Connector</Table.Th><Table.Th /></Table.Tr></Table.Thead>
        <Table.Tbody>
          {servers.map((s) => (
            <Table.Tr key={s.id}>
              <Table.Td><Text size="sm" fw={500}>{s.name}</Text><Text size="xs" c="dimmed" className="mono">{s.address}</Text></Table.Td>
              <Table.Td>
                {ownSystem(s.integration_type)
                  ? <Text size="xs" c="dimmed">On {ownSystemName(s.integration_type)}</Text>
                  : <><Badge color={s.mode === 'active' ? 'green' : 'gray'} variant={s.mode === 'active' ? 'light' : 'filled'}>{s.mode === 'active' ? 'in service' : 'maintenance'}</Badge>{s.mode_reason && <Text size="xs" c="dimmed">{s.mode_reason}</Text>}</>}
              </Table.Td>
              <Table.Td><Tooltip label={s.status_detail || ''} disabled={!s.status_detail}><Text size="sm">{s.status}</Text></Tooltip></Table.Td>
              <Table.Td>
                {ownSystem(s.integration_type)
                  ? <Text size="xs" c="dimmed">Maintained on {ownSystemName(s.integration_type)}</Text>
                  : (
                    <Group gap={4} justify="flex-end" wrap="nowrap">
                      <Button size="xs" variant="light" color={s.mode === 'active' ? 'orange' : 'green'} onClick={() => onMaintain(s)}>{s.mode === 'active' ? 'Maintenance' : 'Return to service'}</Button>
                      <Menu position="bottom-end">
                        <Menu.Target><ActionIcon variant="subtle" aria-label={`More for ${s.name}`}><IconDots size={16} /></ActionIcon></Menu.Target>
                        <Menu.Dropdown><Menu.Item onClick={() => onWindow(s)}>Schedule maintenance window…</Menu.Item></Menu.Dropdown>
                      </Menu>
                    </Group>
                  )}
              </Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
    </Table.ScrollContainer>
  );
}

function NodeRow({ n, onMode, onWindow, onRestart, onUpgrade = () => {}, upgrade, canRestart, canUpgrade = false }: {
  n: Node; onMode: (n: Node, to: 'draining' | 'active') => void; onWindow: (n: Node) => void;
  onRestart: (n: Node) => void; onUpgrade?: (n: Node) => void; upgrade?: UpgradeRequest;
  canRestart: boolean; canUpgrade?: boolean;
}) {
  const upgradeOpen = !!upgrade && ['pending', 'delivered', 'installing'].includes(upgrade.status);
  const upgradeDisabled = !n.online || !n.status.startedAt || n.status.upgradeAgentVersion !== 3 || n.mode !== 'active' || upgradeOpen;
  return (
    <Table.Tr>
      <Table.Td><Group gap={6}><Text size="sm" fw={500}>{n.name}</Text>{n.allocation && <Badge size="xs" variant="light" color={n.allocation === 'dedicated' ? 'blue' : 'gray'}>{n.allocation}</Badge>}</Group>
        {n.allocation === 'dedicated' && <Text size="xs" c="dimmed">only {(n.integrations || []).map((i) => i.name || `#${i.id}`).join(', ')}</Text>}<Text size="xs" c="dimmed" className="mono">{n.role === 'importer' || n.role === 'transcriber' || n.role === 'reviewer' ? (n.status.hostname || n.status.address || 'host not reported') : (n.status.sipAddress || 'address not reported')}{n.role !== 'importer' && n.role !== 'transcriber' && n.role !== 'reviewer' && n.status.hostname ? ` · ${n.status.hostname}` : ''}</Text></Table.Td>
      <Table.Td><NodeState n={n} upgrade={upgrade} />{n.mode !== 'active' && n.mode_reason && <Text size="xs" c="dimmed">{n.mode_reason}{n.mode_set_by_name ? ` — ${n.mode_set_by_name}` : ''}</Text>}</Table.Td>
      {n.role === 'logger'
        ? <Table.Td><Text size="sm">{n.activeCalls} / {n.callLimit ?? n.max_sessions}</Text>
          {n.limitSource && n.limitSource !== 'logger' && <Text size="xs" c={n.limitSource === 'ports' ? 'orange' : 'dimmed'}>{n.limitSource === 'pool' ? 'limit set by the pool' : 'limited by its audio port range'}</Text>}<Text size="xs" c="dimmed">spool {n.spoolSessions} · {bytes(n.status.spoolBytes || 0)}</Text></Table.Td>
        : n.role === 'importer'
          ? <Table.Td><Text size="sm">{n.activeCalls} running · spool {n.spoolSessions} · {bytes(n.status.spoolBytes || 0)}</Text>
            <Text size="xs" c="dimmed">{(n.imports || []).length ? (n.imports || []).map((i) => `${i.name}${!i.enabled ? ' (disabled)' : i.status === 'connected' ? '' : ` (${i.status})`}`).join(', ') : 'no imports assigned'}</Text></Table.Td>
          : n.role === 'oversight' || n.role === 'transcriber'
            ? <Table.Td><Text size="sm">{n.activeCalls} transcribing</Text><Text size="xs" c="dimmed">{n.status.sipListening || (n.role === 'transcriber' ? 'retired whisper.cpp server' : 'engine not reported')}</Text></Table.Td>
            : n.role === 'reviewer'
            ? <Table.Td><Text size="sm">Reading the archive</Text></Table.Td>
            : <Table.Td><Text size="sm">{n.status.placedCalls ?? 0} placed</Text></Table.Td>}
      <Table.Td><Text size="xs" c="dimmed">{n.last_seen_at ? dateTime(n.last_seen_at) : 'never'}</Text></Table.Td>
      <Table.Td>
        <Group gap={4} justify="flex-end" wrap="nowrap">
          {canRestart && n.role === 'logger' && (
            <Tooltip label={upgradeOpen ? 'A software upgrade is queued or installing' : !n.online ? 'Offline loggers must be restarted through their host service manager' : !n.status.startedAt ? 'Update the logger to enable console restart' : 'Drain and restart this logger'}>
              <span><Button size="xs" variant="light" color="red" leftSection={<IconRefresh size={14} />} onClick={() => onRestart(n)}
                disabled={!n.online || !n.status.startedAt || !!n.restartStatus || upgradeOpen}>{n.restartStatus ? 'Restart queued' : 'Restart'}</Button></span>
            </Tooltip>
          )}
          {canUpgrade && n.role === 'logger' && (
            <Tooltip label={upgradeOpen ? 'An upgrade is already in progress' : n.status.upgradeAgentVersion !== 3 ? 'Install the updated signed bootstrap package on this logger first' : !n.online ? 'Logger is offline' : n.mode !== 'active' ? 'Logger must be in service' : 'Drain and upgrade this logger'}>
              <span><Button size="xs" variant="light" leftSection={<IconUpload size={14} />} onClick={() => onUpgrade(n)}
                disabled={upgradeDisabled}>Upgrade</Button></span>
            </Tooltip>
          )}
          {n.mode === 'active'
            ? <Button size="xs" variant="light" color="orange" leftSection={<IconTool size={14} />} onClick={() => onMode(n, 'draining')}>Drain</Button>
            : <Button size="xs" variant="light" color="green" onClick={() => onMode(n, 'active')}
              disabled={!!upgrade && ['delivered', 'installing'].includes(upgrade.status)}>Return to service</Button>}
          <Menu position="bottom-end">
            <Menu.Target><ActionIcon variant="subtle" aria-label={`More for ${n.name}`}><IconDots size={16} /></ActionIcon></Menu.Target>
            <Menu.Dropdown><Menu.Item onClick={() => onWindow(n)}>Schedule maintenance window…</Menu.Item></Menu.Dropdown>
          </Menu>
        </Group>
      </Table.Td>
    </Table.Tr>
  );
}

function UpgradePackagesPanel({ packages }: { packages: UpgradePackage[] }) {
  const qc = useQueryClient();
  const [file, setFile] = useState<File | null>(null);
  const [version, setVersion] = useState('');
  const upload = useMutation({
    mutationFn: () => {
      if (!file) throw new Error('Choose a signed release package');
      const body = new FormData();
      body.append('package', file);
      body.append('version', version);
      return api.upload<UpgradePackage>('/api/upgrades/packages', body);
    },
    onSuccess: (pkg) => {
      notifyOk(`Release ${pkg.version} uploaded`);
      setFile(null);
      setVersion('');
      qc.invalidateQueries({ queryKey: ['upgrades', 'packages'] });
    },
  });
  return (
    <Card withBorder mb="md">
      <Stack gap="sm">
        <div>
          <Text fw={600}>Logger software releases</Text>
          <Text size="sm" c="dimmed">Upload a signed Windows release ZIP. Existing loggers need the one-time signed bootstrap installed locally before console upgrades are enabled.</Text>
        </div>
        <Group align="flex-end">
          <FileInput label="Release ZIP" accept=".zip" value={file} onChange={setFile} />
          <TextInput label="App version" value={version} onChange={(e) => setVersion(e.currentTarget.value)} placeholder="1.2.3" />
          <Button leftSection={<IconUpload size={15} />} onClick={() => upload.mutate()} loading={upload.isPending}
            disabled={!file || !/^\d+\.\d+\.\d+(?:\.\d+)?$/.test(version)}>Upload release</Button>
        </Group>
        {upload.error && <Alert color="red">{(upload.error as Error).message}</Alert>}
        {packages.length > 0 && <Group gap="xs">{packages.map((pkg) =>
          <Badge key={pkg.id} variant="light" color="blue">{pkg.version} · {bytes(pkg.size_bytes)}</Badge>)}</Group>}
      </Stack>
    </Card>
  );
}

export function TopologyPage() {
  const qc = useQueryClient();
  const { session } = useAuth();
  const canRestart = !!session?.grants.some((g) => g.role === 'Administrator');
  const canUpgrade = canRestart;
  const { data, isLoading, error } = useQuery({ queryKey: ['topology'], queryFn: () => api.get<Topology>('/api/topology'), refetchInterval: 5000 });
  const packagesQuery = useQuery({ queryKey: ['upgrades', 'packages'], queryFn: () => api.get<UpgradePackage[]>('/api/upgrades/packages'), enabled: canUpgrade, refetchInterval: 10000 });
  const requestsQuery = useQuery({ queryKey: ['upgrades', 'requests'], queryFn: () => api.get<UpgradeRequest[]>('/api/upgrades/requests'), enabled: canUpgrade, refetchInterval: 5000 });
  const [mode, setMode] = useState<null | { node: Node; to: 'draining' | 'active' }>(null);
  const [restartNode, setRestartNode] = useState<Node | null>(null);
  const [upgradeNode, setUpgradeNode] = useState<Node | null>(null);
  const [server, setServer] = useState<Server | null>(null);
  const [win, setWin] = useState<null | { type: 'recorder' | 'endpoint'; id: number; name: string }>(null);
  const [groupModal, setGroupModal] = useState<null | { group?: GroupRow }>(null);
  if (isLoading) return <Loading />;
  if (error || !data) return <ErrorAlert error={error} />;
  const upgradeByRecorder = new Map<number, UpgradeRequest>();
  for (const request of requestsQuery.data || []) {
    if (!upgradeByRecorder.has(request.recorder_id)) upgradeByRecorder.set(request.recorder_id, request);
  }
  const nameOf = (w: Window) => (w.target_type === 'recorder'
    ? [...data.routers, ...(data.importers || []), ...(data.oversight || []), ...data.ungroupedLoggers, ...data.groups.flatMap((g) => g.loggers)].find((n) => n.id === w.target_id)?.name
    : data.servers.find((s) => s.id === w.target_id)?.name) || `#${w.target_id}`;
  const cancelWindow = (w: Window) => modals.openConfirmModal({
    title: 'Cancel this maintenance window?', labels: { confirm: 'Cancel window', cancel: 'Keep' },
    onConfirm: () => api.del(`/api/maintenance-windows/${w.id}`).then(() => { notifyOk('Window cancelled'); qc.invalidateQueries({ queryKey: ['topology'] }); }).catch(notifyError),
  });
  const nodeHead = (role: 'logger' | 'router' | 'importer' | 'oversight' | 'transcriber' | 'reviewer') => (
    <Table.Thead><Table.Tr><Table.Th>{role === 'logger' ? 'Logger' : role === 'router' ? 'Router' : role === 'oversight' ? 'Auden Oversight' : 'Import server'}</Table.Th><Table.Th>Mode</Table.Th><Table.Th>{role === 'logger' ? 'Calls · spool' : role === 'router' ? 'Calls placed' : role === 'transcriber' ? 'Jobs' : role === 'reviewer' ? 'Archive' : 'Imports · spool'}</Table.Th><Table.Th>Last heartbeat</Table.Th><Table.Th /></Table.Tr></Table.Thead>
  );
  const onMode = (node: Node, to: 'draining' | 'active') => setMode({ node, to });
  const onRestart = (node: Node) => setRestartNode(node);
  const onUpgrade = (node: Node) => setUpgradeNode(node);
  const onWindow = (n: Node) => setWin({ type: 'recorder', id: n.id, name: n.name });
  const serversBy = new Map<number, Server[]>();
  for (const s of data.servers) {
    const list = serversBy.get(s.integration_id) || [];
    list.push(s);
    serversBy.set(s.integration_id, list);
  }
  const groupByIntegration = new Map<number, GroupRow>();
  for (const g of data.groups) for (const s of g.sources) groupByIntegration.set(s.integration_id, g);
  const paths: IntegrationPath[] = data.sourceIntegrations.map((i) => ({
    id: i.id, name: i.name, type: i.type, kind: 'recorded', servers: serversBy.get(i.id) || [], group: groupByIntegration.get(i.id) || null, importer: null,
  }));
  const seen = new Set(paths.map((p) => p.id));
  for (const n of data.importers || []) {
    for (const i of n.imports || []) {
      if (seen.has(i.id)) continue;
      seen.add(i.id);
      paths.push({ id: i.id, name: i.name, type: i.type, kind: 'imported', servers: serversBy.get(i.id) || [], group: null, importer: n });
    }
  }
  for (const [id, servers] of serversBy) {
    if (seen.has(id)) continue;
    const s = servers[0];
    paths.push({ id, name: s.integration_name, type: s.integration_type, kind: 'metadata', servers, group: null, importer: null });
  }
  paths.sort((a, b) => a.name.localeCompare(b.name));
  const shownImporters = new Set(paths.map((p) => p.importer?.id).filter((id): id is number => id != null));
  const idleImporters = (data.importers || []).filter((n) => !shownImporters.has(n.id));
  const sourcelessGroups = data.groups.filter((g) => g.sources.length === 0);
  const recorded = paths.filter((p) => p.kind === 'recorded');
  const lanes: GraphLane[] = [];
  for (const p of recorded) {
    if (!p.group) continue;
    let lane = lanes.find((l) => l.key === `g-${p.group!.id}`);
    if (!lane) {
      lane = {
        key: `g-${p.group.id}`, title: p.group.name, subtitle: '', health: p.group.health, connected: true, sourceIds: [],
        rows: p.group.loggers.map((n) => ({ id: n.id, name: n.name, mode: n.mode, online: n.online, calls: n.activeCalls })),
      };
      lanes.push(lane);
    }
    lane.sourceIds.push(p.id);
  }
  for (const lane of lanes) {
    const names = recorded.filter((p) => lane.sourceIds.includes(p.id)).map((p) => p.name);
    lane.subtitle = names.length > 1 ? `Shared by ${names.join(', ')}` : `Records ${names[0] || lane.title}`;
  }
  for (const g of sourcelessGroups) {
    lanes.push({
      key: `g-${g.id}`, title: g.name, subtitle: 'No source, so routers never send calls here', health: 'idle', connected: false, sourceIds: [],
      rows: g.loggers.map((n) => ({ id: n.id, name: n.name, mode: n.mode, online: n.online, calls: n.activeCalls })),
    });
  }
  if (data.ungroupedLoggers.length > 0) {
    lanes.push({
      key: 'ungrouped', title: 'Not in a group', subtitle: 'Routers never send calls here', health: 'idle', connected: false, sourceIds: [],
      rows: data.ungroupedLoggers.map((n) => ({ id: n.id, name: n.name, mode: n.mode, online: n.online, calls: n.activeCalls })),
    });
  }
  if (recorded.length > 0 && lanes.length === 0) {
    lanes.push({ key: 'none', title: 'No loggers', subtitle: 'No recording group to place calls on', health: 'down', connected: false, sourceIds: [], rows: [] });
  }

  return (
    <>
      <PageHeader title="Topology & maintenance" description={<>SIPREC, Cisco and IPTrade sources keep separate loggers, and sources send their calls through shared or dedicated routers. Cloud integrations are pulled by an import server. Drain any server to take it out of service without losing recordings. Register nodes under <Link to="/integrations">Integrations → Recorders</Link>.</>}
        actions={<Button leftSection={<IconPlus size={16} />} onClick={() => setGroupModal({})}>New recording group</Button>} />

      {(data.colocation || []).length > 0 && (
        <Alert color="orange" mb="md" icon={<IconAlertTriangle size={18} />} title="Routers are not separated from loggers">
          <Stack gap={4}>{data.colocation.map((c, i) => <Text key={i} size="sm">{c.message}</Text>)}</Stack>
        </Alert>
      )}

      {(data.portWarnings || []).length > 0 && (
        <Alert color="orange" mb="md" icon={<IconAlertTriangle size={18} />} title="Audio port range too small">
          <Stack gap={4}>{(data.portWarnings || []).map((w) => <Text key={w.id} size="sm">{w.message}</Text>)}</Stack>
        </Alert>
      )}

      {(data.pendingSources || []).length > 0 && (
        <Alert color="red" mb="md" icon={<IconAlertTriangle size={18} />} title="Sources waiting for recording readiness">
          <Text size="sm">Calls from these addresses are refused until all required routers and loggers are ready. Do not send live calls yet.</Text>
          <Stack gap={4}>{(data.pendingSources || []).map((s) => <Text key={`${s.groupId}-${s.integrationId}-${s.match}`} size="sm">
            {s.name} ({s.match}): {s.blockers.join('; ')}.
          </Text>)}</Stack>
        </Alert>
      )}

      {canUpgrade && (
        <>
          {packagesQuery.error && <Alert color="red" mb="md">Could not load upgrade releases: {(packagesQuery.error as Error).message}</Alert>}
          {requestsQuery.error && <Alert color="red" mb="md">Could not load upgrade status: {(requestsQuery.error as Error).message}</Alert>}
          <UpgradePackagesPanel packages={packagesQuery.data || []} />
        </>
      )}

      {recorded.length > 0 && (
        <TopologyGraph
          sources={recorded.map((p) => ({
            id: p.id, name: p.name, typeLabel: typeLabel(p.type), groupId: p.group?.id ?? null, health: p.group ? p.group.health : 'down' as const,
            note: p.type === 'cisco_cucm'
              ? 'The Cisco team puts these subscribers in maintenance on CUCM. This app keeps recording the calls they send.'
              : p.type === 'bt_vrcommand'
              ? 'Turrets open the control session to a router. The router chooses a logger at its site, and the audio goes straight to that logger. Maintenance of the turret is on the BT system.'
              : p.type === 'bt_siprec'
              ? 'Turrets and TPO servers are maintained on the BT system. Give the turrets two routers (primary and secondary recorder) so either can be drained.'
              : 'Put this PBX or SBC in maintenance on that system. This app keeps recording the calls it sends.',
            servers: p.servers.map((s) => ({ id: s.id, name: s.name })),
          }))}
          routers={data.routers.map((r) => ({ id: r.id, name: r.name, mode: r.mode, online: r.online, placed: r.status.placedCalls ?? 0,
            allocation: r.allocation, integrations: (r.integrations || []).map((i) => i.name || `#${i.id}`),
            sourceIds: data.groups.flatMap((g) => g.sources).filter((s) => (s.routers || []).some((x) => x.id === r.id)).map((s) => s.integration_id) }))}
          lanes={lanes}
          onRecorderMode={(id, to) => { const node = [...data.routers, ...(data.importers || []), ...(data.oversight || []), ...data.ungroupedLoggers, ...data.groups.flatMap((g) => g.loggers)].find((n) => n.id === id); if (node) setMode({ node, to }); }}
          onScheduleRecorder={(id, name) => setWin({ type: 'recorder', id, name })}
        />
      )}

      {(recorded.length > 0 || data.routers.length > 0) && (
        <Card withBorder mb="md">
          <Title order={5} mb={4}>Routers</Title>
          <Text size="xs" c="dimmed" mb="xs">SIPREC, Cisco and IPTrade sources send their calls here. A shared router takes every integration; a dedicated router only the integrations allocated to it (set on the router under Integrations → Recorders, or on the integration’s Routers tab). Draining one closes its IPTrade control sessions and answers SIP keepalives with 503, so sources use the other router. Give each data centre its own router and the loggers at that site.</Text>
          {data.routers.length === 0
            ? <Alert color="blue" variant="light">No routers registered. A source would have to send straight to a logger, and draining that logger then depends on the source failing over when the logger answers 503.</Alert>
            : <Table.ScrollContainer minWidth={700}><Table>{nodeHead('router')}<Table.Tbody>{data.routers.map((n) => <NodeRow key={n.id} n={n} onMode={onMode} onWindow={onWindow} onRestart={onRestart} canRestart={canRestart} />)}</Table.Tbody></Table></Table.ScrollContainer>}
        </Card>
      )}

      <Title order={4} mb="xs">Integrations</Title>
      <Text size="sm" c="dimmed" mb="md">Source servers, routers and loggers for each integration.</Text>
      {paths.length === 0 && <Alert color="blue" variant="light" mb="md">No integrations yet. Add a source under Integrations, then a recording group for its loggers.</Alert>}
      <Stack gap="md" mb="md">
        {paths.map((p) => {
          const shared = p.group ? p.group.sources.filter((s) => s.integration_id !== p.id).map((s) => s.name) : [];
          const health = p.kind === 'recorded' ? (p.group ? HEALTH[p.group.health] : { color: 'red', label: 'NOT RECORDING' }) : null;
          return (
            <Card withBorder key={p.id}>
              <Group justify="space-between" align="flex-start" mb="sm">
                <div>
                  <Group gap="xs">
                    <Title order={5}><Anchor component={Link} to={`/integrations/${p.id}`}>{p.name}</Anchor></Title>
                    <Badge variant="light">{typeLabel(p.type)}</Badge>
                    {health && <Badge color={health.color}>{health.label}</Badge>}
                    {p.group && <Badge variant="outline">{p.group.redundancy === '2n' ? '2N' : 'N+1'}</Badge>}
                  </Group>
                  {p.kind === 'recorded' && p.group && (
                    <Text size="xs" c="dimmed">{p.group.org_unit_name} · recording group {p.group.name} · {p.group.inService} of {p.group.loggers.length} logger(s) taking new calls · minimum {p.group.min_active_loggers} · {p.group.max_calls_per_logger ? `up to ${p.group.max_calls_per_logger} calls per logger` : 'no pool call limit'} · room for {p.group.capacity} calls now{shared.length ? ` · also records ${shared.join(', ')}` : ''}</Text>
                  )}
                  {p.kind === 'recorded' && !p.group && <Text size="xs" c="red">Not in a recording group, so routers have nowhere to place its calls.</Text>}
                  {p.kind === 'imported' && <Text size="xs" c="dimmed">Pulled by an import server. The platform keeps the data while that server is drained.</Text>}
                  {p.kind === 'metadata' && <Text size="xs" c="dimmed">Metadata only. These servers do not send audio to a router or a logger.</Text>}
                </div>
                {p.group && <Button size="xs" variant="default" onClick={() => setGroupModal({ group: p.group! })}>Edit group</Button>}
              </Group>
              <Stack gap="md">
                {p.kind === 'recorded' && (
                  <>
                    <Stage step="1" title="Source servers" hint={p.type === 'cisco_cucm'
                      ? 'The Cisco team puts a subscriber in maintenance on CUCM. This app keeps recording the calls that subscriber still sends.'
                      : p.type === 'bt_vrcommand'
                      ? 'Turrets and TPO servers are maintained on the BT system. Point each turret at the routers (vrc://router:port, then the other data centre). A router forwards the control session to a logger at its own site.'
                      : p.type === 'bt_siprec'
                      ? 'Turrets and TPO servers are maintained on the BT system. Give the turrets two routers (primary and secondary recorder) so either can be drained.'
                      : 'Put this PBX or SBC in maintenance on that system. This app keeps recording the calls it sends.'}>
                      <ServerRows servers={p.servers} onMaintain={setServer} onWindow={(s) => setWin({ type: 'endpoint', id: s.id, name: `${p.name} / ${s.name}` })} />
                    </Stage>
                    {(() => {
                      const src = p.group?.sources.find((s) => s.integration_id === p.id);
                      const rs = src?.routers || [];
                      return (
                        <Text size="xs" c={src?.noRouter ? 'red' : 'dimmed'}>
                          Routers: {rs.length ? rs.map((r) => `${r.name}${r.inService ? '' : ' (not in service)'}`).join(', ') : 'none allocated'}
                          {src?.noRouter ? ' — no router in service takes its calls, so they are not being recorded.' : ''}
                          {' '}<Anchor component={Link} to={`/integrations/${p.id}`} size="xs">Allocate</Anchor>
                        </Text>
                      );
                    })()}
                    <Stage step="2" title="Loggers" hint={p.type === 'bt_vrcommand'
                      ? (p.group ? `These loggers receive the control session from a router at the same site, and the turret sends the audio to the logger the router picked.${shared.length ? ` The same loggers also record ${shared.join(', ')}.` : ''}` : 'Add this integration to a recording group, and add loggers to that group. Until then the routers have nowhere to forward these turrets.')
                      : (p.group ? `Its routers place this integration’s calls only on the loggers in ${p.group.name}.${shared.length ? ` The same loggers also record ${shared.join(', ')}.` : ''}` : 'Add this integration to a recording group, and add loggers to that group. Until then its routers have nowhere to place its calls.')}>
                      {!p.group || p.group.loggers.length === 0
                        ? <Alert color="red" variant="light">{p.group ? 'No loggers in this recording group.' : 'No recording group.'}</Alert>
                        : <Table.ScrollContainer minWidth={600}><Table>{nodeHead('logger')}<Table.Tbody>{p.group.loggers.map((n) => <NodeRow key={n.id} n={n} onMode={onMode} onWindow={onWindow} onRestart={onRestart} canRestart={canRestart} />)}</Table.Tbody></Table></Table.ScrollContainer>}
                    </Stage>
                  </>
                )}
                {p.kind === 'imported' && (
                  <Stage step="1" title="Import server" hint="Draining stops new import passes. Importing resumes from the saved position. To keep importing during maintenance, move the integration to another import server on its Import tab.">
                    {p.importer
                      ? <Table.ScrollContainer minWidth={700}><Table>{nodeHead('importer')}<Table.Tbody><NodeRow n={p.importer} onMode={onMode} onWindow={onWindow} onRestart={onRestart} canRestart={canRestart} /></Table.Tbody></Table></Table.ScrollContainer>
                      : <Alert color="red" variant="light">No import server assigned.</Alert>}
                  </Stage>
                )}
                {p.kind === 'metadata' && (
                  <Stage step="1" title="Servers" hint="Connectors fail over away from a server in maintenance, and its downtime is not alarmed.">
                    <ServerRows servers={p.servers} onMaintain={setServer} onWindow={(s) => setWin({ type: 'endpoint', id: s.id, name: `${p.name} / ${s.name}` })} />
                  </Stage>
                )}
              </Stack>
            </Card>
          );
        })}
      </Stack>

      {sourcelessGroups.length > 0 && (
        <Stack gap="md" mb="md">
          <Title order={5}>Recording groups with no integration</Title>
          {sourcelessGroups.map((g) => (
            <Card withBorder key={g.id}>
              <Group justify="space-between" mb="xs">
                <div>
                  <Group gap="xs"><Title order={5}>{g.name}</Title><Badge color="red">no source</Badge></Group>
                  <Text size="xs" c="dimmed">{g.org_unit_name} · routers never send calls here until an integration is added</Text>
                </div>
                <Button size="xs" variant="default" onClick={() => setGroupModal({ group: g })}>Edit group</Button>
              </Group>
              {g.loggers.length === 0 ? <Alert color="red" variant="light">No loggers in this group.</Alert> : (
                <Table.ScrollContainer minWidth={600}><Table>{nodeHead('logger')}<Table.Tbody>{g.loggers.map((n) => <NodeRow key={n.id} n={n} onMode={onMode} onWindow={onWindow} onRestart={onRestart} onUpgrade={onUpgrade} upgrade={upgradeByRecorder.get(n.id)} canRestart={canRestart} canUpgrade={canUpgrade} />)}</Table.Tbody></Table></Table.ScrollContainer>
              )}
            </Card>
          ))}
        </Stack>
      )}

      {idleImporters.length > 0 && (
        <Card withBorder mb="md">
          <Title order={5} mb="xs">Import servers with no integration</Title>
          <Text size="xs" c="dimmed" mb="xs">Assign an integration on its Import tab. Until then this server pulls nothing.</Text>
          <Table.ScrollContainer minWidth={700}><Table>{nodeHead('importer')}<Table.Tbody>{idleImporters.map((n) => <NodeRow key={n.id} n={n} onMode={onMode} onWindow={onWindow} onRestart={onRestart} canRestart={canRestart} />)}</Table.Tbody></Table></Table.ScrollContainer>
        </Card>
      )}

      {(data.oversight || []).length > 0 && (
        <Card withBorder mb="md">
          <Title order={5} mb="xs">Auden Oversight</Title>
          <Text size="xs" c="dimmed" mb="xs">Reviews calls and chats from this console, and writes their transcripts when Settings → Archiving & speech → Transcription is Auden Oversight. Recording continues if it is stopped.</Text>
          <Table.ScrollContainer minWidth={700}><Table>{nodeHead('oversight')}<Table.Tbody>{(data.oversight || []).map((n) => <NodeRow key={n.id} n={n} onMode={onMode} onWindow={onWindow} onRestart={onRestart} canRestart={canRestart} />)}</Table.Tbody></Table></Table.ScrollContainer>
        </Card>
      )}

      {data.ungroupedLoggers.length > 0 && (
        <Card withBorder mb="md">
          <Title order={5} mb="xs">Loggers not in a group</Title>
          <Text size="xs" c="dimmed" mb="xs">Routers never send calls to these; only SBCs configured with their address directly. Add them to a group under Integrations → Recorders.</Text>
          <Table.ScrollContainer minWidth={600}><Table>{nodeHead('logger')}<Table.Tbody>{data.ungroupedLoggers.map((n) => <NodeRow key={n.id} n={n} onMode={onMode} onWindow={onWindow} onRestart={onRestart} onUpgrade={onUpgrade} upgrade={upgradeByRecorder.get(n.id)} canRestart={canRestart} canUpgrade={canUpgrade} />)}</Table.Tbody></Table></Table.ScrollContainer>
        </Card>
      )}

      <Card withBorder>
        <Title order={5} mb="xs">Maintenance windows</Title>
        {data.windows.length === 0 ? <Text size="sm" c="dimmed">None scheduled.</Text> : (
          <Table>
            <Table.Thead><Table.Tr><Table.Th>Server</Table.Th><Table.Th>From</Table.Th><Table.Th>To</Table.Th><Table.Th>Reason</Table.Th><Table.Th>Status</Table.Th><Table.Th /></Table.Tr></Table.Thead>
            <Table.Tbody>
              {data.windows.map((w) => (
                <Table.Tr key={w.id}>
                  <Table.Td>{nameOf(w)}</Table.Td><Table.Td><Text size="sm">{dateTime(w.starts_at)}</Text></Table.Td><Table.Td><Text size="sm">{dateTime(w.ends_at)}</Text></Table.Td>
                  <Table.Td><Text size="sm">{w.reason}</Text></Table.Td>
                  <Table.Td><Badge variant="light" color={w.status === 'active' ? 'orange' : w.status === 'scheduled' ? 'blue' : 'gray'}>{w.status}</Badge></Table.Td>
                  <Table.Td>{w.status === 'scheduled' && <Button size="xs" variant="subtle" color="red" onClick={() => cancelWindow(w)}>Cancel</Button>}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </Card>

      {mode && <ModeModal node={mode.node} to={mode.to} onClose={() => setMode(null)} />}
      {restartNode && <RestartModal node={restartNode} onClose={() => setRestartNode(null)} />}
      {upgradeNode && <UpgradeModal node={upgradeNode} packages={packagesQuery.data || []} onClose={() => setUpgradeNode(null)} />}
      {server && <ServerModeModal server={server} onClose={() => setServer(null)} />}
      {win && <WindowModal target={win} onClose={() => setWin(null)} />}
      {groupModal && <GroupModal group={groupModal.group} topo={data} onClose={() => setGroupModal(null)} />}
    </>
  );
}
