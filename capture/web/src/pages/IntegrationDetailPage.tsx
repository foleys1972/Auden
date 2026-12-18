import {
  ActionIcon, Alert, Anchor, Badge, Button, Card, Group, Menu, Modal, NumberInput, ScrollArea, SegmentedControl, Select, Stack, Switch, Table, Tabs, Text, TextInput, Textarea, Title, Tooltip,
} from '@mantine/core';
import { DateTimePicker } from '@mantine/dates';
import { modals } from '@mantine/modals';
import { IconArrowLeft, IconDots, IconFileImport, IconPencil, IconPlus, IconSearch, IconTrash } from '@tabler/icons-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api, qs } from '../api';
import type { Endpoint, IdentityMapping, Integration, IntegrationType, Sighting, Trader } from '../types';
import { ErrorAlert, Loading, OrgUnitSelect, notifyError, notifyOk, options } from '../components/common';
import { dateTime } from '../format';
import { HEALTH_COLOR, SettingsFields, useIntegrationTypes } from './IntegrationsPage';
import { CdrTab, CustomFieldsTab } from '../components/IntegrationFields';
import { RetiredBanner, RetireModal } from '../components/IntegrationLifecycle';
import { TokenModal, managerTypes } from './RecordersTab';

const ENDPOINT_COLOR: Record<string, string> = { up: 'green', down: 'red', degraded: 'yellow', unknown: 'gray' };

interface ImporterRow { id: number; name: string; role: string; import_type?: string | null; import_types?: string[] | null; online: boolean; enabled: boolean; mode: string }

/** Which import server pulls this integration, and how the import is going (reported by that server). */
function ImportTab({ integ, type }: { integ: Integration; type: IntegrationType }) {
  const qc = useQueryClient();
  const recs = useQuery({ queryKey: ['recorders'], queryFn: () => api.get<{ recorders: ImporterRow[] }>('/api/recorders') });
  const importers = (recs.data?.recorders || []).filter((r) => r.role === 'importer' && (managerTypes(r).length === 0 || managerTypes(r).includes(integ.type)));
  const [importerId, setImporterId] = useState<string | null>(integ.importer_id ? String(integ.importer_id) : null);
  useEffect(() => setImporterId(integ.importer_id ? String(integ.importer_id) : null), [integ.importer_id]);
  const save = useMutation({
    mutationFn: () => api.patch(`/api/integrations/${integ.id}`, { importerId: importerId ? Number(importerId) : null }),
    onSuccess: () => { notifyOk(importerId ? 'Import manager assigned — it picks this up within 30 seconds' : 'Import manager removed — importing stops'); qc.invalidateQueries({ queryKey: ['integration', integ.id] }); qc.invalidateQueries({ queryKey: ['integrations'] }); },
    onError: notifyError,
  });
  const st = integ.import_status || {};
  const enabledBy = type.importer?.enabledBy;
  const off = enabledBy && !integ.config[enabledBy];
  return (
    <Stack maw={820}>
      {off && <Alert color="yellow">Importing is switched off in Settings ({type.fields.find((f) => f.key === enabledBy)?.label}).</Alert>}
      {!integ.enabled && <Alert color="gray">The integration is disabled: nothing is imported until it is enabled.</Alert>}
      <Group align="flex-end">
        <Select label="Import manager" placeholder={importers.length ? `Choose a manager allowed to import ${type.label}` : `No manager is allowed to import ${type.label}`} clearable w={360}
          description="One integration is imported by one manager, so two managers do not download the same meetings. You can also assign it from the import manager card on the Integrations page. A repeat upload of an item already archived is kept as the first copy."
          data={importers.map((r) => ({ value: String(r.id), label: `${r.name}${r.online ? '' : ' (offline)'}${r.mode !== 'active' ? ` (${r.mode})` : ''}` }))}
          value={importerId} onChange={setImporterId} />
        <Button onClick={() => save.mutate()} loading={save.isPending} disabled={String(integ.importer_id ?? '') === String(importerId ?? '')}>Save</Button>
      </Group>
      <Table>
        <Table.Tbody>
          <Table.Tr><Table.Td w={200}><Text size="sm" c="dimmed">Last report</Text></Table.Td><Table.Td><Text size="sm">{st.at ? `${dateTime(st.at)} from ${st.importer}` : 'none yet'}</Text></Table.Td></Table.Tr>
          <Table.Tr><Table.Td><Text size="sm" c="dimmed">Last successful pass</Text></Table.Td><Table.Td><Text size="sm">{st.lastSuccessAt ? dateTime(st.lastSuccessAt) : '—'}</Text></Table.Td></Table.Tr>
          <Table.Tr><Table.Td><Text size="sm" c="dimmed">Status</Text></Table.Td><Table.Td><Text size="sm">{st.detail || '—'}</Text></Table.Td></Table.Tr>
          <Table.Tr><Table.Td><Text size="sm" c="dimmed">Archived from this source</Text></Table.Td><Table.Td>
            <Anchor component={Link} to={`/recordings?integrationId=${integ.id}`} size="sm">{integ.imported ?? 0} records — open in search</Anchor></Table.Td></Table.Tr>
        </Table.Tbody>
      </Table>
      {st.streams && Object.keys(st.streams).length > 0 && (
        <Table>
          <Table.Thead><Table.Tr><Table.Th>Stream</Table.Th><Table.Th>Imported</Table.Th><Table.Th>Already archived</Table.Th><Table.Th>Errors</Table.Th><Table.Th>Resume point</Table.Th></Table.Tr></Table.Thead>
          <Table.Tbody>
            {Object.entries(st.streams).map(([k, v]) => (
              <Table.Tr key={k}>
                <Table.Td><Text size="sm">{k}</Text></Table.Td>
                <Table.Td>{v.imported}</Table.Td>
                <Table.Td>{v.skipped}</Table.Td>
                <Table.Td>{v.errors ? <Tooltip label={v.lastError || ''} multiline w={360}><Text size="sm" c="red">{v.errors}</Text></Tooltip> : 0}</Table.Td>
                <Table.Td><Text size="xs" className="mono">{v.cursor ? (/^\d{4}-/.test(v.cursor) ? dateTime(v.cursor) : v.cursor) : '—'}</Text></Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}
      <Text size="xs" c="dimmed">Counts are since the import server last started. Each item is kept in the import server's spool until the console confirms it is archived, and the resume point lives here in the console, so a replacement import server carries on where this one stopped.</Text>
    </Stack>
  );
}

const useTraders = () => useQuery({ queryKey: ['traders'], queryFn: () => api.get<{ traders: Trader[] }>('/api/org/traders') });

function SettingsTab({ integ, type }: { integ: Integration; type: IntegrationType }) {
  const qc = useQueryClient();
  const nav = useNavigate();
  const { data: t } = useIntegrationTypes();
  const [name, setName] = useState(integ.name);
  const [orgUnitId, setOrgUnitId] = useState<string | null>(String(integ.org_unit_id));
  const [poolMode, setPoolMode] = useState(integ.pool_mode);
  const [config, setConfig] = useState<Record<string, any>>(integ.config);
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  const [metadataForId, setMetadataForId] = useState<string | null>(integ.metadata_for_id ? String(integ.metadata_for_id) : null);
  const siprecs = useQuery({
    queryKey: ['integrations'],
    queryFn: () => api.get<{ integrations: Integration[] }>('/api/integrations'),
    enabled: integ.type === 'bt_wba',
  });
  useEffect(() => {
    setName(integ.name); setConfig(integ.config); setPoolMode(integ.pool_mode); setSecrets({});
    setMetadataForId(integ.metadata_for_id ? String(integ.metadata_for_id) : null);
  }, [integ]);
  const save = useMutation({
    mutationFn: () => api.patch(`/api/integrations/${integ.id}`, {
      name, orgUnitId: Number(orgUnitId), poolMode, config, secrets,
      ...(integ.type === 'bt_wba' ? { metadataForId: metadataForId ? Number(metadataForId) : null } : {}),
    }),
    onSuccess: () => { notifyOk('Integration saved'); setSecrets({}); qc.invalidateQueries({ queryKey: ['integration', integ.id] }); qc.invalidateQueries({ queryKey: ['integrations'] }); },
  });
  const del = () => modals.openConfirmModal({
    title: `Delete ${integ.name}?`, labels: { confirm: 'Delete', cancel: 'Cancel' }, confirmProps: { color: 'red' },
    children: <Text size="sm">Only possible if it has no identity mappings or recordings; otherwise disable it.</Text>,
    onConfirm: () => api.del(`/api/integrations/${integ.id}`).then(() => { notifyOk('Deleted'); qc.invalidateQueries({ queryKey: ['integrations'] }); nav('/integrations'); }).catch(notifyError),
  });
  return (
    <Stack maw={600}>
      <TextInput label="Name" value={name} onChange={(e) => setName(e.currentTarget.value)} />
      <OrgUnitSelect label="Serves org unit" value={orgUnitId} onChange={setOrgUnitId} allowDeselect={false} />
      {type.pool && (
        <Select label="Server pool mode" allowDeselect={false} value={poolMode} onChange={(v) => setPoolMode(v!)}
          data={type.pool.modes.map((m) => ({ value: m, label: (t?.modes[m] || m).split(' — ')[0] }))}
          description={t?.modes[poolMode]} />
      )}
      {integ.type === 'bt_wba' && (
        <Select label="SIPREC integration" clearable searchable value={metadataForId} onChange={setMetadataForId}
          placeholder="Choose the PBX or SBC"
          description="This WBA feed enriches recordings from that integration only. Until one is chosen, its calls are kept and not matched."
          data={(siprecs.data?.integrations || []).filter((i) => (i.type === 'sip' || i.type === 'bt_siprec') && !i.retired_at).map((i) => ({ value: String(i.id), label: i.name }))} />
      )}
      <SettingsFields fields={type.fields} config={config} secrets={secrets} secretsSet={integ.secretsSet} onConfig={setConfig} onSecrets={setSecrets} />
      {save.error && <Alert color="red">{(save.error as Error).message}</Alert>}
      <Group justify="space-between">
        <Button onClick={() => save.mutate()} loading={save.isPending}>Save settings</Button>
        <Button variant="subtle" color="red" leftSection={<IconTrash size={14} />} onClick={del}>Delete integration</Button>
      </Group>
    </Stack>
  );
}

function ServerModal({ integ, type, server, onClose }: { integ: Integration; type: IntegrationType; server?: Endpoint; onClose: () => void }) {
  const qc = useQueryClient();
  const [f, setF] = useState({ name: server?.name || '', address: server?.address || '', priority: server?.priority ?? (integ.endpoints.length + 1), enabled: server?.enabled ?? true });
  const m = useMutation({
    mutationFn: () => (server ? api.patch(`/api/integrations/${integ.id}/endpoints/${server.id}`, f) : api.post(`/api/integrations/${integ.id}/endpoints`, f)),
    onSuccess: () => { notifyOk('Server saved'); qc.invalidateQueries({ queryKey: ['integration', integ.id] }); onClose(); },
  });
  return (
    <Modal opened onClose={onClose} title={server ? `Edit ${server.name}` : `Add to ${type.pool!.label.toLowerCase()}`}>
      <Stack>
        <TextInput label="Name" placeholder="e.g. subscriber-2" value={f.name} onChange={(e) => setF({ ...f, name: e.currentTarget.value })} />
        <TextInput label={type.pool!.addressLabel} required placeholder={type.pool!.placeholder} value={f.address} onChange={(e) => setF({ ...f, address: e.currentTarget.value })} />
        {integ.pool_mode === 'failover' && (
          <NumberInput label="Priority" description="1 is tried first; equal priorities share the same tier" min={1} max={99} value={f.priority} onChange={(v) => setF({ ...f, priority: Number(v) || 1 })} />
        )}
        <Switch label="Enabled" description={integ.type === 'cisco_cucm'
          ? 'A disabled subscriber is removed from this integration. Putting it in maintenance is done by the Cisco team on CUCM.'
          : integ.type === 'sip' || integ.type === 'bt_siprec' || integ.type === 'bt_vrcommand'
            ? `A disabled ${integ.type === 'sip' ? 'PBX or SBC' : 'turret or TPO'} is removed from this integration. Putting it in maintenance is done on that system.`
            : 'A disabled server is removed from the pool. Maintenance, on the server list, makes connectors fail over without deleting it.'} checked={f.enabled} onChange={(e) => setF({ ...f, enabled: e.currentTarget.checked })} />
        {m.error && <Alert color="red">{(m.error as Error).message}</Alert>}
        <Group justify="flex-end"><Button variant="default" onClick={onClose}>Cancel</Button><Button onClick={() => m.mutate()} loading={m.isPending}>Save</Button></Group>
      </Stack>
    </Modal>
  );
}

function ServerMaintenanceModal({ integ, server, onClose }: { integ: Integration; server: Endpoint; onClose: () => void }) {
  const qc = useQueryClient();
  const to = server.mode === 'maintenance' ? 'active' : 'maintenance';
  const [reason, setReason] = useState('');
  const m = useMutation({
    mutationFn: () => api.post<{ warning: string | null }>(`/api/integration-servers/${server.id}/mode`, { mode: to, reason }),
    onSuccess: (r) => {
      notifyOk(r.warning || (to === 'maintenance' ? `${server.name} in maintenance` : `${server.name} back in service`));
      qc.invalidateQueries({ queryKey: ['integration', integ.id] });
      qc.invalidateQueries({ queryKey: ['topology'] });
      onClose();
    },
  });
  return (
    <Modal opened onClose={onClose} title={to === 'maintenance' ? `Put ${server.name} in maintenance` : `Return ${server.name} to service`}>
      <Stack>
        <Text size="sm">{to === 'maintenance'
          ? 'Connectors stop using this server and fail over to the rest of the pool. Its downtime is not alarmed.'
          : 'This server is in service again, and connectors may use it.'}</Text>
        {to === 'maintenance' && <Textarea label="Reason" required autosize value={reason} onChange={(e) => setReason(e.currentTarget.value)} />}
        {m.error && <Alert color="red">{(m.error as Error).message}</Alert>}
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>Cancel</Button>
          <Button color={to === 'maintenance' ? 'orange' : 'green'} onClick={() => m.mutate()} loading={m.isPending} disabled={to === 'maintenance' && !reason.trim()}>{to === 'maintenance' ? 'Put in maintenance' : 'Return to service'}</Button>
        </Group>
      </Stack>
    </Modal>
  );
}

interface NodeRow {
  id: number; name: string; role: 'logger' | 'router' | 'importer'; group_id: number | null; group_name: string | null; org_unit_id: number; org_unit_name: string;
  enabled: boolean; online: boolean; mode: string; max_sessions: number; status: { activeCalls?: number; sipAddress?: string };
  router_integrations?: { id: number; name: string }[];
}
interface GroupOption { id: number; name: string; org_unit_name: string; redundancy: string; sources: { integration_id: number; name: string }[]; loggers: { id: number }[] }

const useNodes = () => useQuery({ queryKey: ['recorders'], queryFn: () => api.get<{ recorders: NodeRow[] }>('/api/recorders') });

/** Refresh everything that shows routers, loggers or groups. */
function useRefresh(integ: Integration) {
  const qc = useQueryClient();
  return () => {
    qc.invalidateQueries({ queryKey: ['integration', integ.id] });
    qc.invalidateQueries({ queryKey: ['integration', String(integ.id)] });
    qc.invalidateQueries({ queryKey: ['recorders'] });
    qc.invalidateQueries({ queryKey: ['topology'] });
  };
}

/** How a new router or logger gets into the system: register it here, then install it with the token. */
function InstallSteps({ role }: { role: 'router' | 'logger' }) {
  return (
    <Stack gap={4}>
      <Text size="sm" fw={500}>How it gets into the system</Text>
      <Text size="sm"><b>Easiest — let it ask to join:</b> install the Auden app (<code>siprec-node.exe</code>) on the new server, add a node with the role <b>{role === 'router' ? 'Router' : 'Logger'}</b>, and enter this console’s address (<code>{window.location.host}</code>). Approve it under Integrations → Recorders → Join requests (check the code matches), and it connects by itself. You do not need this form.</Text>
      <Text size="sm"><b>Or register it here:</b> you get a token, shown once. Paste it into the app on the new server, then start the node.</Text>
      <Text size="sm">Either way it shows as online here within a few seconds.</Text>
      {role === 'router'
        ? <Text size="sm">Then point the PBX / SBC / CUCM at its address. Until it is running, this integration’s calls keep going to the routers it uses now, so nothing is lost while you set it up.</Text>
        : <Text size="sm">Routers start placing this integration’s calls on it as soon as it is online and in service.</Text>}
    </Stack>
  );
}

/** Register a new router (this integration's own) or logger (in its recording group). */
function NewNodeModal({ integ, role, groupId, shared, onClose }: { integ: Integration; role: 'router' | 'logger'; groupId?: number; shared?: boolean; onClose: () => void }) {
  const refresh = useRefresh(integ);
  const [f, setF] = useState({ name: '', orgUnitId: String(integ.org_unit_id) as string | null, maxSessions: 500 });
  const [token, setToken] = useState<string | null>(null);
  const m = useMutation({
    mutationFn: () => api.post<{ id: number; token: string }>('/api/recorders', role === 'router'
      ? { role, name: f.name.trim(), orgUnitId: Number(f.orgUnitId), integrationIds: shared ? [] : [integ.id] }
      : { role, name: f.name.trim(), orgUnitId: Number(f.orgUnitId), groupId, maxSessions: f.maxSessions }),
    onSuccess: (r) => { refresh(); setToken(r.token); },
  });
  if (token) return <TokenModal name={f.name.trim()} token={token} role={role} onClose={onClose} />;
  return (
    <Modal opened onClose={onClose} size="lg" title={role === 'router' ? (shared ? 'New shared router' : `New router for ${integ.name}`) : `New logger for ${integ.name}`}>
      <Stack>
        <Text size="sm" c="dimmed">{role === 'router'
          ? (shared ? 'A shared router takes the calls of every integration that has no routers of its own, this one included.' : 'It takes calls from this integration only. Other integrations can join it later from their own page.')
          : `It joins recording group ${integ.recording?.group.name ?? ''}, and records this integration’s calls${integ.recording?.group.alsoRecords.length ? ` and ${integ.recording.group.alsoRecords.map((x) => x.name).join(', ')}` : ''}.`}</Text>
        <TextInput label="Name" required data-autofocus placeholder={role === 'router' ? 'e.g. lon-router-c' : 'e.g. lon-logger-c'} value={f.name} onChange={(e) => setF({ ...f, name: e.currentTarget.value })} />
        <OrgUnitSelect label="Site / org unit" required value={f.orgUnitId} onChange={(v) => setF({ ...f, orgUnitId: v })} allowDeselect={false} />
        {role === 'logger' && <NumberInput label="Capacity (concurrent calls)" description="The group’s Calls per logger and the logger’s audio port range can lower this" min={1} max={10000} value={f.maxSessions} onChange={(v) => setF({ ...f, maxSessions: Number(v) || 1 })} />}
        <Card withBorder padding="sm"><InstallSteps role={role} /></Card>
        {m.error && <Alert color="red">{(m.error as Error).message}</Alert>}
        <Group justify="flex-end"><Button variant="default" onClick={onClose}>Cancel</Button><Button onClick={() => m.mutate()} loading={m.isPending} disabled={!f.name.trim() || !f.orgUnitId}>Register</Button></Group>
      </Stack>
    </Modal>
  );
}

/**
 * Sets this integration's own routers. A router left with no integration joins the shared routers: the server asks
 * first (409), and this asks the admin before sending it again with confirmShared.
 */
function useSetOwnRouters(integ: Integration) {
  const refresh = useRefresh(integ);
  return (routerIds: number[], done?: () => void) => {
    const send = (confirmShared: boolean) => api.put(`/api/integrations/${integ.id}/routers`, { routerIds, confirmShared })
      .then(() => { notifyOk(routerIds.length ? 'Routers updated' : `${integ.name} now uses the shared routers`); refresh(); done?.(); })
      .catch((err) => {
        if (err && err.status === 409 && !confirmShared) {
          modals.openConfirmModal({
            title: 'The router joins the shared routers', labels: { confirm: 'Continue', cancel: 'Cancel' },
            children: <Text size="sm">{err.message}</Text>, onConfirm: () => send(true),
          });
        } else notifyError(err);
      });
    send(false);
  };
}

/** Pick a router that is already registered: a shared one, or one that serves another integration. */
function AddRouterModal({ integ, onClose }: { integ: Integration; onClose: () => void }) {
  const nodes = useNodes();
  const setOwn = useSetOwnRouters(integ);
  const [pick, setPick] = useState<string | null>(null);
  const ownIds = (integ.routers || []).filter((r) => r.dedicated).map((r) => r.id);
  const options = (nodes.data?.recorders || []).filter((r) => r.role === 'router' && !ownIds.includes(r.id));
  const chosen = options.find((r) => String(r.id) === pick);
  const sharedNow = chosen && !(chosen.router_integrations || []).length;
  const sharedLeft = (nodes.data?.recorders || []).filter((r) => r.role === 'router' && !(r.router_integrations || []).length && r.id !== chosen?.id).length;
  return (
    <Modal opened onClose={onClose} title={`Add an existing router to ${integ.name}`}>
      <Stack>
        <Select label="Router" searchable placeholder={options.length ? 'Choose a router' : 'No other routers registered'} value={pick} onChange={setPick}
          data={options.map((r) => ({ value: String(r.id), label: `${r.name} — ${(r.router_integrations || []).length ? `serves ${(r.router_integrations || []).map((x) => x.name).join(', ')}` : 'shared'}${r.online ? '' : ' (offline)'}` }))} />
        {chosen && !sharedNow && <Text size="sm">{chosen.name} will serve {integ.name} as well as {(chosen.router_integrations || []).map((x) => x.name).join(', ')}.</Text>}
        {sharedNow && (
          <Alert color="yellow">
            {chosen!.name} is a shared router. It becomes a router of {integ.name} only, and stops taking calls from integrations that use the shared routers.
            {sharedLeft === 0 ? ' It is the last shared router: integrations without routers of their own would have none.' : ''}
          </Alert>
        )}
        <Group justify="flex-end"><Button variant="default" onClick={onClose}>Cancel</Button>
          <Button disabled={!chosen} onClick={() => setOwn([...ownIds, chosen!.id], onClose)}>Add router</Button></Group>
      </Stack>
    </Modal>
  );
}

/**
 * Where this integration's calls go: the shared routers (small sites: one pair for everything) or routers of its own
 * (new ones, or routers it shares with chosen integrations). Then its recording group and loggers.
 */
function RoutersTab({ integ }: { integ: Integration }) {
  const routers = integ.routers || [];
  const own = routers.filter((r) => r.dedicated);
  const [choice, setChoice] = useState<'shared' | 'own'>(own.length ? 'own' : 'shared');
  useEffect(() => { setChoice((integ.routers || []).some((r) => r.dedicated) ? 'own' : 'shared'); }, [integ.routers]);
  const [modal, setModal] = useState<null | 'new' | 'newShared' | 'existing'>(null);
  const setOwn = useSetOwnRouters(integ);
  const retired = !!integ.retired_at;
  const live = routers.filter((r) => !r.pending);
  const inService = live.filter((r) => r.enabled && r.mode === 'active' && r.online);
  const backToShared = () => modals.openConfirmModal({
    title: `Use the shared routers for ${integ.name}?`, labels: { confirm: 'Use the shared routers', cancel: 'Cancel' },
    children: <Text size="sm">It stops having routers of its own ({own.map((r) => r.name).join(', ')}). Point its PBX / SBC at the shared routers first: they take its calls straight away.</Text>,
    onConfirm: () => setOwn([]),
  });
  const removeOwn = (r: typeof routers[number]) => modals.openConfirmModal({
    title: `Remove ${r.name} from ${integ.name}?`, labels: { confirm: 'Remove', cancel: 'Cancel' }, confirmProps: { color: 'red' },
    children: <Text size="sm">{own.length === 1 ? `${integ.name} then uses the shared routers again. ` : ''}Take it out of the PBX / SBC configuration first.</Text>,
    onConfirm: () => setOwn(own.filter((x) => x.id !== r.id).map((x) => x.id)),
  });
  const target = integ.type === 'cisco_cucm' ? 'CUCM recording profile (SIP trunk)' : integ.type === 'bt_vrcommand' ? 'turrets’ recorder list' : 'PBX / SBC recording server';
  return (
    <Stack>
      <Title order={5}>Routers</Title>
      <SegmentedControl value={choice} onChange={(v) => setChoice(v as 'shared' | 'own')} disabled={retired} fullWidth
        data={[{ value: 'shared', label: 'Shared routers' }, { value: 'own', label: 'Its own routers' }]} />
      <Text size="sm" c="dimmed">{choice === 'shared'
        ? 'For smaller sites: one pair of routers takes the calls of every integration that has no routers of its own.'
        : 'Routers for this integration: new ones, or routers it shares with integrations you choose. Other integrations’ calls do not use them.'}</Text>

      {choice === 'shared' && own.length > 0 && (
        <Alert color="blue" variant="light">
          <Group justify="space-between">
            <Text size="sm">{integ.name} has routers of its own: {own.map((r) => r.name).join(', ')}.</Text>
            <Button size="xs" variant="light" onClick={backToShared}>Use the shared routers instead</Button>
          </Group>
        </Alert>
      )}
      {choice === 'shared' && !retired && (
        <Group><Button size="xs" leftSection={<IconPlus size={14} />} onClick={() => setModal('newShared')}>Register a new shared router</Button></Group>
      )}
      {choice === 'own' && !retired && (
        <Group>
          <Button size="xs" leftSection={<IconPlus size={14} />} onClick={() => setModal('new')}>Register a new router</Button>
          <Button size="xs" variant="light" onClick={() => setModal('existing')}>Add an existing router</Button>
        </Group>
      )}
      {choice === 'own' && !own.length && <Text size="sm" c="dimmed">No routers of its own yet. Until one is running, its calls go to the shared routers below.</Text>}

      {!inService.length && (
        <Alert color="red" title="No router in service for this integration">
          {live.length ? 'Its routers are offline, disabled or drained.' : 'There are no shared routers and it has none of its own.'} Its calls are not being recorded.
        </Alert>
      )}
      <Text size="sm">Point the {target} at these routers. List at least two for failover.</Text>
      <Table.ScrollContainer minWidth={650}>
        <Table>
          <Table.Thead><Table.Tr><Table.Th>Router</Table.Th><Table.Th>Type</Table.Th><Table.Th>Address to send calls to</Table.Th><Table.Th>Status</Table.Th><Table.Th /></Table.Tr></Table.Thead>
          <Table.Tbody>
            {!routers.length && <Table.Tr><Table.Td colSpan={5}><Text c="dimmed" ta="center" py="md">No routers — register one</Text></Table.Td></Table.Tr>}
            {routers.map((r) => (
              <Table.Tr key={r.id} c={r.enabled ? undefined : 'dimmed'}>
                <Table.Td fw={500}>{r.name}</Table.Td>
                <Table.Td>
                  <Badge size="sm" variant="light" color={r.dedicated ? 'blue' : 'gray'}>{r.dedicated ? 'own' : 'shared'}</Badge>
                  {r.alsoServes.length > 0 && <Text size="xs" c="dimmed">also {r.alsoServes.map((x) => x.name).join(', ')}</Text>}
                </Table.Td>
                <Table.Td className="mono">{integ.type === 'bt_vrcommand' ? (r.vrcListening || '—') : (r.sipAddress || '—')}</Table.Td>
                <Table.Td>
                  {r.pending ? <Badge color="gray" variant="light">not installed yet</Badge>
                    : !r.enabled ? <Badge color="gray">disabled</Badge>
                      : r.mode !== 'active' ? <Badge color="orange" variant="light">{r.mode}</Badge>
                        : r.online ? <Badge color="green" variant="light">in service</Badge> : <Badge color="red" variant="light">offline</Badge>}
                </Table.Td>
                <Table.Td>{r.dedicated && !retired && <ActionIcon variant="subtle" color="red" onClick={() => removeOwn(r)} aria-label={`Remove ${r.name}`}><IconTrash size={14} /></ActionIcon>}</Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </Table.ScrollContainer>
      {own.length === 1 && !own[0].pending && <Text size="xs" c="dimmed">Only one router of its own: add a second so either can be drained without stopping its recording.</Text>}

      <LoggersSection integ={integ} />
      {modal === 'new' && <NewNodeModal integ={integ} role="router" onClose={() => setModal(null)} />}
      {modal === 'newShared' && <NewNodeModal integ={integ} role="router" shared onClose={() => setModal(null)} />}
      {modal === 'existing' && <AddRouterModal integ={integ} onClose={() => setModal(null)} />}
    </Stack>
  );
}

/** Put this integration in a recording group: a new one, or one that already records other integrations. */
function GroupModal({ integ, onClose }: { integ: Integration; onClose: () => void }) {
  const refresh = useRefresh(integ);
  const topo = useQuery({ queryKey: ['topology'], queryFn: () => api.get<{ groups: GroupOption[] }>('/api/topology') });
  const [mode, setMode] = useState<'new' | 'join'>('new');
  const [f, setF] = useState({ name: `${integ.name} loggers`, orgUnitId: String(integ.org_unit_id) as string | null, redundancy: 'n_plus_1', minActiveLoggers: 1 });
  const [pick, setPick] = useState<string | null>(null);
  const bib = integ.type === 'cisco_cucm' || integ.type === 'bt_vrcommand';
  const m = useMutation({
    mutationFn: () => {
      if (mode === 'new') return api.post('/api/recording-groups', { ...f, orgUnitId: Number(f.orgUnitId), integrationIds: [integ.id] });
      const g = (topo.data?.groups || []).find((x) => String(x.id) === pick)!;
      return api.patch(`/api/recording-groups/${g.id}`, { integrationIds: [...g.sources.map((s) => s.integration_id), integ.id] });
    },
    onSuccess: () => { notifyOk('Recording group set'); refresh(); onClose(); },
  });
  return (
    <Modal opened onClose={onClose} title={`Recording group for ${integ.name}`}>
      <Stack>
        <SegmentedControl value={mode} onChange={(v) => setMode(v as 'new' | 'join')} fullWidth
          data={[{ value: 'new', label: 'New group' }, { value: 'join', label: 'Join an existing group' }]} />
        {mode === 'new' ? (
          <>
            <TextInput label="Name" required value={f.name} onChange={(e) => setF({ ...f, name: e.currentTarget.value })} />
            <OrgUnitSelect label="Site" required value={f.orgUnitId} onChange={(v) => setF({ ...f, orgUnitId: v })} allowDeselect={false} />
            <Select label="Redundancy" allowDeselect={false} value={f.redundancy} onChange={(v) => setF({ ...f, redundancy: v || 'n_plus_1' })}
              data={[{ value: 'n_plus_1', label: 'N+1 — each call on one logger, spare loggers take over' }, ...(bib ? [] : [{ value: '2n', label: '2N — each call recorded on two loggers' }])]} />
            <NumberInput label="Minimum loggers in service" min={0} max={100} value={f.minActiveLoggers} onChange={(v) => setF({ ...f, minActiveLoggers: Number(v) || 0 })} />
          </>
        ) : (
          <Select label="Group" placeholder="Choose a group" value={pick} onChange={setPick}
            data={(topo.data?.groups || []).map((g) => ({ value: String(g.id), label: `${g.name} (${g.org_unit_name}) — ${g.loggers.length} logger(s)${g.sources.length ? `, records ${g.sources.map((s) => s.name).join(', ')}` : ''}` }))} />
        )}
        <Text size="xs" c="dimmed">Its loggers then record this integration’s calls. Calls per logger and other settings are in Topology &amp; maintenance.</Text>
        {m.error && <Alert color="red">{(m.error as Error).message}</Alert>}
        <Group justify="flex-end"><Button variant="default" onClick={onClose}>Cancel</Button>
          <Button onClick={() => m.mutate()} loading={m.isPending} disabled={mode === 'new' ? !f.name.trim() || !f.orgUnitId : !pick}>{mode === 'new' ? 'Create group' : 'Join group'}</Button></Group>
      </Stack>
    </Modal>
  );
}

/** Move a registered logger into this integration's recording group. */
function MoveLoggerModal({ integ, onClose }: { integ: Integration; onClose: () => void }) {
  const refresh = useRefresh(integ);
  const nodes = useNodes();
  const groupId = integ.recording!.group.id;
  const [pick, setPick] = useState<string | null>(null);
  const options = (nodes.data?.recorders || []).filter((r) => r.role === 'logger' && r.group_id !== groupId);
  const chosen = options.find((r) => String(r.id) === pick);
  const busy = chosen && (chosen.status.activeCalls || 0) > 0;
  const m = useMutation({
    mutationFn: () => api.patch(`/api/recorders/${chosen!.id}`, { groupId }),
    onSuccess: () => { notifyOk(`${chosen!.name} moved to ${integ.recording!.group.name}`); refresh(); onClose(); },
  });
  return (
    <Modal opened onClose={onClose} title={`Move a logger to ${integ.recording!.group.name}`}>
      <Stack>
        <Select label="Logger" searchable placeholder={options.length ? 'Choose a logger' : 'No other loggers registered'} value={pick} onChange={setPick}
          data={options.map((r) => ({ value: String(r.id), label: `${r.name} — ${r.group_name ? `in ${r.group_name}` : 'no group'}${r.online ? `, ${r.status.activeCalls || 0} call(s) now` : ' (offline)'}` }))} />
        {chosen?.group_name && <Text size="sm">It stops recording the integrations of {chosen.group_name}.</Text>}
        {busy && <Alert color="orange">{chosen!.name} is recording {chosen!.status.activeCalls} call(s). Drain it in Topology &amp; maintenance first, so they finish where they are.</Alert>}
        {m.error && <Alert color="red">{(m.error as Error).message}</Alert>}
        <Group justify="flex-end"><Button variant="default" onClick={onClose}>Cancel</Button>
          <Button onClick={() => m.mutate()} loading={m.isPending} disabled={!chosen || !!busy}>Move logger</Button></Group>
      </Stack>
    </Modal>
  );
}

/** The recording group this integration is in, and the loggers that record its calls. */
function LoggersSection({ integ }: { integ: Integration }) {
  const rec = integ.recording;
  const retired = !!integ.retired_at;
  const [modal, setModal] = useState<null | 'group' | 'new' | 'move'>(null);
  return (
    <Stack gap="xs" mt="md">
      <Title order={5}>Loggers</Title>
      {rec === undefined ? (
        <Text size="sm" c="dimmed">The console did not report this integration’s loggers. Restart the console to pick up this version.</Text>
      ) : !rec ? (
        <Alert color="red" variant="light" title="Not in a recording group">
          <Stack gap="xs">
            <Text size="sm">Loggers belong to a recording group. Until this integration is in one, its routers have nowhere to place its calls.</Text>
            {!retired && <Group><Button size="xs" onClick={() => setModal('group')}>Choose a recording group</Button></Group>}
          </Stack>
        </Alert>
      ) : (
        <>
          <Text size="sm" c="dimmed">
            Recording group <b>{rec.group.name}</b> ({rec.group.org_unit_name}) · {rec.group.redundancy === '2n' ? '2N' : 'N+1'} · {rec.inService} of {rec.loggers.length} logger(s) taking new calls · minimum {rec.group.min_active_loggers}
            {rec.group.max_calls_per_logger ? ` · up to ${rec.group.max_calls_per_logger} calls per logger` : ''}
            {rec.group.alsoRecords.length ? ` · the same loggers also record ${rec.group.alsoRecords.map((x) => x.name).join(', ')}` : ''}
          </Text>
          {!retired && (
            <Group>
              <Button size="xs" leftSection={<IconPlus size={14} />} onClick={() => setModal('new')}>Register a new logger</Button>
              <Button size="xs" variant="light" onClick={() => setModal('move')}>Move an existing logger here</Button>
              <Button size="xs" variant="subtle" onClick={() => setModal('group')}>Change group</Button>
            </Group>
          )}
          {rec.inService < Math.max(1, rec.group.min_active_loggers) && (
            <Alert color={rec.inService === 0 ? 'red' : 'orange'} variant="light">
              {rec.inService === 0 ? 'No logger is taking new calls: this integration’s calls are not being recorded.' : `Only ${rec.inService} logger(s) taking new calls, below the group’s minimum of ${rec.group.min_active_loggers}.`}
            </Alert>
          )}
          <Table.ScrollContainer minWidth={600}>
            <Table>
              <Table.Thead><Table.Tr><Table.Th>Logger</Table.Th><Table.Th>Status</Table.Th><Table.Th>Calls</Table.Th><Table.Th>Spool</Table.Th><Table.Th>Last seen</Table.Th></Table.Tr></Table.Thead>
              <Table.Tbody>
                {!rec.loggers.length && <Table.Tr><Table.Td colSpan={5}><Text c="dimmed" ta="center" py="md">No loggers in this recording group — register one</Text></Table.Td></Table.Tr>}
                {rec.loggers.map((l) => (
                  <Table.Tr key={l.id} c={l.enabled ? undefined : 'dimmed'}>
                    <Table.Td><Text size="sm" fw={500}>{l.name}</Text><Text size="xs" c="dimmed" className="mono">{l.sipAddress || 'address not reported'}</Text></Table.Td>
                    <Table.Td>
                      {!l.lastSeenAt ? <Badge color="gray" variant="light">not installed yet</Badge>
                        : !l.enabled ? <Badge color="gray">disabled</Badge>
                          : l.mode !== 'active' ? <Badge color="orange" variant="light">{l.mode}</Badge>
                            : l.online ? <Badge color="green" variant="light">{l.eligible ? 'in service' : 'full'}</Badge> : <Badge color="red" variant="light">offline</Badge>}
                      {l.mode !== 'active' && l.modeReason && <Text size="xs" c="dimmed">{l.modeReason}</Text>}
                    </Table.Td>
                    <Table.Td><Text size="sm">{l.activeCalls} / {l.callLimit}</Text></Table.Td>
                    <Table.Td><Text size="sm" c={l.spoolSessions ? 'orange' : undefined}>{l.spoolSessions} waiting</Text></Table.Td>
                    <Table.Td><Text size="xs" c="dimmed">{l.lastSeenAt ? dateTime(l.lastSeenAt) : 'never'}</Text></Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          </Table.ScrollContainer>
        </>
      )}
      {modal === 'group' && <GroupModal integ={integ} onClose={() => setModal(null)} />}
      {modal === 'new' && rec && <NewNodeModal integ={integ} role="logger" groupId={rec.group.id} onClose={() => setModal(null)} />}
      {modal === 'move' && rec && <MoveLoggerModal integ={integ} onClose={() => setModal(null)} />}
    </Stack>
  );
}

function ServersTab({ integ, type }: { integ: Integration; type: IntegrationType }) {
  const qc = useQueryClient();
  const { data: t } = useIntegrationTypes();
  const [modal, setModal] = useState<null | { server?: Endpoint }>(null);
  const [maintain, setMaintain] = useState<Endpoint | null>(null);
  if (!type.pool) return <Alert color="gray">{type.label} is a cloud service — there are no servers to manage.</Alert>;
  const onTheirSystem = integ.type === 'cisco_cucm' || integ.type === 'sip' || integ.type === 'bt_siprec' || integ.type === 'bt_vrcommand';
  const maintainedOn = integ.type === 'cisco_cucm' ? 'CUCM' : integ.type === 'bt_siprec' || integ.type === 'bt_vrcommand' ? 'the BT turret system' : 'the PBX';
  const remove = (s: Endpoint) => modals.openConfirmModal({
    title: `Remove ${s.name} from the pool?`, labels: { confirm: 'Remove', cancel: 'Cancel' }, confirmProps: { color: 'red' },
    onConfirm: () => api.del(`/api/integrations/${integ.id}/endpoints/${s.id}`).then(() => { notifyOk('Removed'); qc.invalidateQueries({ queryKey: ['integration', integ.id] }); }).catch(notifyError),
  });
  const toggle = (s: Endpoint) => api.patch(`/api/integrations/${integ.id}/endpoints/${s.id}`, { enabled: !s.enabled })
    .then(() => qc.invalidateQueries({ queryKey: ['integration', integ.id] })).catch(notifyError);
  return (
    <>
      <Group justify="space-between" mb="sm">
        <Text size="sm" c="dimmed"><b>{integ.pool_mode.replace('_', ' ')}</b> — {t?.modes[integ.pool_mode]?.split(' — ')[1]}. Shared credentials are on the Settings tab. {onTheirSystem ? `Maintenance is done on ${maintainedOn}. This app keeps recording the calls it still sends.` : ''}</Text>
        <Button size="xs" leftSection={<IconPlus size={14} />} onClick={() => setModal({})}>Add server</Button>
      </Group>
      <Table.ScrollContainer minWidth={700}>
        <Table>
          <Table.Thead><Table.Tr>{integ.pool_mode === 'failover' && <Table.Th>Priority</Table.Th>}<Table.Th>Server</Table.Th><Table.Th>{type.pool.addressLabel}</Table.Th><Table.Th>Status</Table.Th><Table.Th>Mode</Table.Th><Table.Th>Last seen</Table.Th><Table.Th>In service</Table.Th><Table.Th /></Table.Tr></Table.Thead>
          <Table.Tbody>
            {integ.endpoints.length === 0 && <Table.Tr><Table.Td colSpan={8}><Text c="dimmed" ta="center" py="md">No servers in the pool yet</Text></Table.Td></Table.Tr>}
            {integ.endpoints.map((s) => (
              <Table.Tr key={s.id} c={s.enabled ? undefined : 'dimmed'}>
                {integ.pool_mode === 'failover' && <Table.Td>{s.priority}</Table.Td>}
                <Table.Td fw={500}>{s.name}</Table.Td>
                <Table.Td className="mono">{s.address}</Table.Td>
                <Table.Td><Badge size="sm" variant="light" color={ENDPOINT_COLOR[s.status]}>{s.status === 'unknown' ? 'not polled yet' : s.status}</Badge>{s.status_detail && <Text size="xs" c="dimmed">{s.status_detail}</Text>}</Table.Td>
                <Table.Td>{onTheirSystem ? <Text size="xs" c="dimmed">On {maintainedOn}</Text> : <><Badge size="sm" variant="light" color={s.mode === 'maintenance' ? 'gray' : 'green'}>{s.mode === 'maintenance' ? 'maintenance' : 'in service'}</Badge>{s.mode_reason && <Text size="xs" c="dimmed">{s.mode_reason}</Text>}</>}</Table.Td>
                <Table.Td><Text size="sm">{dateTime(s.last_seen_at)}</Text></Table.Td>
                <Table.Td><Switch size="xs" checked={s.enabled} onChange={() => toggle(s)} aria-label={`${s.name} in service`} /></Table.Td>
                <Table.Td>
                  <Group gap={4} justify="flex-end" wrap="nowrap">
                    {!onTheirSystem && <Button size="xs" variant="light" color={s.mode === 'maintenance' ? 'green' : 'orange'} onClick={() => setMaintain(s)}>{s.mode === 'maintenance' ? 'Return to service' : 'Maintenance'}</Button>}
                    <ActionIcon variant="subtle" onClick={() => setModal({ server: s })} aria-label={`Edit ${s.name}`}><IconPencil size={14} /></ActionIcon>
                    <ActionIcon variant="subtle" color="red" onClick={() => remove(s)} aria-label={`Remove ${s.name}`}><IconTrash size={14} /></ActionIcon>
                  </Group>
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </Table.ScrollContainer>
      {modal && <ServerModal integ={integ} type={type} server={modal.server} onClose={() => setModal(null)} />}
      {maintain && <ServerMaintenanceModal integ={integ} server={maintain} onClose={() => setMaintain(null)} />}
    </>
  );
}

/** Map an identity to a person — new mapping, allocation of an unmapped sighting, or reassignment. */
function MapModal({ integ, type, preset, reassign, onClose }: {
  integ: Integration; type: IntegrationType; preset?: { kind: string; value: string; firstSeen?: string }; reassign?: IdentityMapping; onClose: () => void;
}) {
  const qc = useQueryClient();
  const traders = useTraders();
  const [kind, setKind] = useState<string | null>(reassign?.kind || preset?.kind || type.identityKinds[0].key);
  const [value, setValue] = useState(reassign?.value || preset?.value || '');
  const [traderId, setTraderId] = useState<string | null>(null);
  const [when, setWhen] = useState<Date | null>(preset?.firstSeen ? new Date(preset.firstSeen) : null);
  const people = (traders.data?.traders || []).filter((t) => t.active && t.id !== reassign?.trader_id);
  const m = useMutation({
    mutationFn: () => (reassign
      ? api.post<{ attributed?: number }>(`/api/identities/${reassign.id}/reassign`, { traderId: Number(traderId), at: when?.toISOString() })
      : api.post<{ attributed?: number }>(`/api/integrations/${integ.id}/identities`, { kind, value, traderId: Number(traderId), validFrom: when?.toISOString() })),
    onSuccess: (row) => {
      const n = row.attributed || 0;
      notifyOk(n ? `${reassign ? 'Reassigned' : 'Mapped'} — ${n} call${n === 1 ? '' : 's'} filed under them` : (reassign ? 'Reassigned' : 'Mapped'));
      qc.invalidateQueries({ queryKey: ['identities', integ.id] });
      qc.invalidateQueries({ queryKey: ['unmapped', integ.id] });
      qc.invalidateQueries({ queryKey: ['integrations'] });
      onClose();
    },
  });
  const kindLabel = type.identityKinds.find((k) => k.key === kind)?.label;
  return (
    <Modal opened lockScroll={false} styles={{ content: { overflow: 'visible' } }} onClose={onClose} title={reassign ? `Reassign ${kindLabel} ${reassign.value}` : preset ? `Allocate ${kindLabel} ${preset.value}` : 'Map an identity to a person'}>
      <Stack>
        {reassign && <Alert color="blue" variant="light">Currently {reassign.trader_name}. Calls before the change stay with them; calls after it go to the new person.</Alert>}
        {!reassign && (
          <>
            <Select label="Identity type" allowDeselect={false} value={kind} onChange={setKind} data={type.identityKinds.map((k) => ({ value: k.key, label: k.label }))} disabled={!!preset} />
            <TextInput label="Value" required placeholder={kind === 'extension' ? 'e.g. 1234' : ''} value={value} onChange={(e) => setValue(e.currentTarget.value)} disabled={!!preset} />
          </>
        )}
        <Select label={reassign ? 'New owner' : 'User'} description="The person these calls are filed under" required searchable allowDeselect={false}
          placeholder={traders.isLoading ? 'Loading people…' : people.length ? 'Choose a person' : 'No people in the org units you can see'}
          nothingFoundMessage="No matching person" value={traderId} onChange={setTraderId} data-autofocus
          comboboxProps={{ withinPortal: false }}
          data={options(people, (t) => t.id, (t) => `${t.display_name} (${t.login}) · ${t.org_unit_name}`)}
          error={traders.error ? (traders.error as Error).message : undefined} />
        <DateTimePicker label={reassign ? 'Change takes effect' : 'Valid from'} description={when ? 'Calls from this time that carried this identity and have no person yet are filed under them.' : 'Empty means now, so earlier calls stay unassigned.'} clearable value={when} onChange={setWhen} maxDate={new Date()} popoverProps={{ withinPortal: false }} />
        {m.error && <Alert color="red">{(m.error as Error).message}</Alert>}
        <Group justify="flex-end"><Button variant="default" onClick={onClose}>Cancel</Button><Button onClick={() => m.mutate()} loading={m.isPending} disabled={!traderId || (!reassign && !value.trim())}>{reassign ? 'Reassign' : 'Map'}</Button></Group>
      </Stack>
    </Modal>
  );
}

function ImportModal({ integ, type, onClose }: { integ: Integration; type: IntegrationType; onClose: () => void }) {
  const qc = useQueryClient();
  const [text, setText] = useState('');
  const [when, setWhen] = useState<Date | null>(null);
  const [result, setResult] = useState<null | { dryRun: boolean; imported: number; failed: number; results: { line: number; ok: boolean; error?: string; trader?: string; kind?: string; value?: string }[] }>(null);
  const rows = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/^kind\s*,/i.test(l)).map((l) => {
    const [kind, value, trader] = l.split(/[,;\t]/).map((x) => x.trim());
    return { kind, value, trader };
  });
  const run = useMutation({
    mutationFn: (dryRun: boolean) => api.post<NonNullable<typeof result>>(`/api/integrations/${integ.id}/identities/import`, { rows, validFrom: when?.toISOString(), dryRun }),
    onSuccess: (r, dryRun) => {
      setResult(r);
      if (!dryRun && !r.failed) { notifyOk(`Imported ${r.imported} mappings`); qc.invalidateQueries({ queryKey: ['identities', integ.id] }); qc.invalidateQueries({ queryKey: ['integrations'] }); onClose(); }
    },
  });
  return (
    <Modal opened onClose={onClose} title="Import identity mappings" size="xl">
      <Stack>
        <Text size="sm">One mapping per line: <code>kind,value,person login</code>. Kinds for {type.label}: {type.identityKinds.map((k) => <code key={k.key}> {k.key}</code>)}.</Text>
        <Textarea autosize minRows={6} maxRows={14} className="mono" placeholder={`kind,value,login\n${type.identityKinds[0].key},1234,amorgan\n${type.identityKinds[0].key},1235,jrivera`}
          value={text} onChange={(e) => { setText(e.currentTarget.value); setResult(null); }} />
        <DateTimePicker label="Valid from" description="Leave empty for now" clearable value={when} onChange={setWhen} maxDate={new Date()} />
        {result && (
          <Alert color={result.failed ? 'red' : 'green'} title={result.failed ? `${result.failed} of ${result.results.length} rows have problems — nothing was saved` : `All ${result.results.length} rows are valid`}>
            <ScrollArea.Autosize mah={220}>
              {result.results.filter((r) => !r.ok || result.failed === 0).slice(0, 200).map((r) => (
                <Text key={r.line} size="xs" c={r.ok ? undefined : 'red'}>Line {r.line}: {r.ok ? `${r.kind} ${r.value} → ${r.trader}` : r.error}</Text>
              ))}
            </ScrollArea.Autosize>
          </Alert>
        )}
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>Cancel</Button>
          <Button variant="light" onClick={() => run.mutate(true)} loading={run.isPending && run.variables} disabled={!rows.length}>Check {rows.length} rows</Button>
          <Button onClick={() => run.mutate(false)} loading={run.isPending && !run.variables} disabled={!rows.length || !result || result.failed > 0}>Import</Button>
        </Group>
      </Stack>
    </Modal>
  );
}

function IdentitiesTab({ integ, type }: { integ: Integration; type: IntegrationType }) {
  const qc = useQueryClient();
  const [q, setQ] = useState('');
  const [history, setHistory] = useState('current');
  const [modal, setModal] = useState<null | { kind: 'map' | 'import' } | { kind: 'reassign'; m: IdentityMapping }>(null);
  const { data, isLoading } = useQuery({
    queryKey: ['identities', integ.id, q, history],
    queryFn: () => api.get<{ identities: IdentityMapping[] }>(`/api/integrations/${integ.id}/identities${qs({ q, history: history === 'all' ? 'true' : '' })}`),
  });
  const kindLabel = (k: string) => type.identityKinds.find((x) => x.key === k)?.label || k;
  const refresh = () => { qc.invalidateQueries({ queryKey: ['identities', integ.id] }); qc.invalidateQueries({ queryKey: ['integrations'] }); };
  const end = (m: IdentityMapping) => modals.openConfirmModal({
    title: `End mapping ${m.value} → ${m.trader_name}?`, labels: { confirm: 'End now', cancel: 'Cancel' },
    children: <Text size="sm">New calls from {m.value} will no longer be attributed to {m.trader_name} and will appear under Unmapped. Past calls are unchanged.</Text>,
    onConfirm: () => api.post(`/api/identities/${m.id}/end`, {}).then(() => { notifyOk('Mapping ended'); refresh(); }).catch(notifyError),
  });
  const del = (m: IdentityMapping) => modals.openConfirmModal({
    title: `Delete mapping ${m.value} → ${m.trader_name}?`, labels: { confirm: 'Delete', cancel: 'Cancel' }, confirmProps: { color: 'red' },
    children: <Text size="sm">Use this only to correct a mistake. Mappings that have attributed calls can only be ended.</Text>,
    onConfirm: () => api.del(`/api/identities/${m.id}`).then(() => { notifyOk('Deleted'); refresh(); }).catch(notifyError),
  });
  return (
    <>
      <Group justify="space-between" mb="sm" wrap="wrap">
        <Group>
          <TextInput placeholder="Search value or person" leftSection={<IconSearch size={14} />} value={q} onChange={(e) => setQ(e.currentTarget.value)} />
          <SegmentedControl size="xs" value={history} onChange={setHistory} data={[{ value: 'current', label: 'Current' }, { value: 'all', label: 'Include history' }]} />
        </Group>
        <Group gap="xs">
          <Button size="xs" variant="default" leftSection={<IconFileImport size={14} />} onClick={() => setModal({ kind: 'import' })}>Import CSV</Button>
          <Button size="xs" leftSection={<IconPlus size={14} />} onClick={() => setModal({ kind: 'map' })}>Map identity</Button>
        </Group>
      </Group>
      {isLoading ? <Loading /> : (
        <Table.ScrollContainer minWidth={800}>
          <Table>
            <Table.Thead><Table.Tr><Table.Th>Identity</Table.Th><Table.Th>Value</Table.Th><Table.Th>Person</Table.Th><Table.Th>From</Table.Th><Table.Th>To</Table.Th><Table.Th /></Table.Tr></Table.Thead>
            <Table.Tbody>
              {data?.identities.length === 0 && <Table.Tr><Table.Td colSpan={6}><Text c="dimmed" ta="center" py="md">No mappings{q ? ' match' : ' yet'}</Text></Table.Td></Table.Tr>}
              {data?.identities.map((m) => (
                <Table.Tr key={m.id} c={m.valid_to ? 'dimmed' : undefined}>
                  <Table.Td><Text size="sm">{kindLabel(m.kind)}</Text></Table.Td>
                  <Table.Td className="mono">{m.value}</Table.Td>
                  <Table.Td><Text size="sm">{m.trader_name}</Text><Text size="xs" c="dimmed">{m.trader_login} · {m.trader_org_unit}</Text></Table.Td>
                  <Table.Td><Tooltip label={m.created_by_name ? `by ${m.created_by_name}` : 'seeded'}><Text size="sm">{dateTime(m.valid_from)}</Text></Tooltip></Table.Td>
                  <Table.Td>{m.valid_to ? <Tooltip label={m.ended_by_name ? `ended by ${m.ended_by_name}` : ''}><Text size="sm">{dateTime(m.valid_to)}</Text></Tooltip> : <Badge size="sm" color="green" variant="light">current</Badge>}</Table.Td>
                  <Table.Td>
                    {!m.valid_to && (
                      <Menu position="bottom-end">
                        <Menu.Target><ActionIcon variant="subtle" aria-label={`Actions for ${m.value}`}><IconDots size={16} /></ActionIcon></Menu.Target>
                        <Menu.Dropdown>
                          <Menu.Item onClick={() => setModal({ kind: 'reassign', m })}>Reassign to someone else</Menu.Item>
                          <Menu.Item onClick={() => end(m)}>End mapping</Menu.Item>
                          {!m.used && <Menu.Item color="red" onClick={() => del(m)}>Delete (correct a mistake)</Menu.Item>}
                        </Menu.Dropdown>
                      </Menu>
                    )}
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </Table.ScrollContainer>
      )}
      {modal?.kind === 'map' && <MapModal integ={integ} type={type} onClose={() => setModal(null)} />}
      {modal?.kind === 'reassign' && <MapModal integ={integ} type={type} reassign={modal.m} onClose={() => setModal(null)} />}
      {modal?.kind === 'import' && <ImportModal integ={integ} type={type} onClose={() => setModal(null)} />}
    </>
  );
}

function UnmappedTab({ integ, type }: { integ: Integration; type: IntegrationType }) {
  const [allocating, setAllocating] = useState<Sighting | null>(null);
  const { data, isLoading } = useQuery({ queryKey: ['unmapped', integ.id], queryFn: () => api.get<{ unmapped: Sighting[] }>(`/api/integrations/${integ.id}/unmapped`) });
  const kindLabel = (k: string) => type.identityKinds.find((x) => x.key === k)?.label || k;
  if (isLoading) return <Loading />;
  return (
    <>
      <Text size="sm" c="dimmed" mb="sm">Identities seen on calls that aren’t mapped to anyone. Their calls are recorded but have no person attached until you allocate them.</Text>
      <Table.ScrollContainer minWidth={600}>
        <Table>
          <Table.Thead><Table.Tr><Table.Th>Identity</Table.Th><Table.Th>Value</Table.Th><Table.Th>Calls</Table.Th><Table.Th>First seen</Table.Th><Table.Th>Last seen</Table.Th><Table.Th /></Table.Tr></Table.Thead>
          <Table.Tbody>
            {data?.unmapped.length === 0 && <Table.Tr><Table.Td colSpan={6}><Text c="dimmed" ta="center" py="md">Nothing to allocate — every identity seen is mapped</Text></Table.Td></Table.Tr>}
            {data?.unmapped.map((s) => (
              <Table.Tr key={`${s.kind}-${s.value}`}>
                <Table.Td>{kindLabel(s.kind)}</Table.Td><Table.Td className="mono">{s.value}</Table.Td><Table.Td>{s.calls}</Table.Td>
                <Table.Td><Text size="sm">{dateTime(s.first_seen)}</Text></Table.Td><Table.Td><Text size="sm">{dateTime(s.last_seen)}</Text></Table.Td>
                <Table.Td><Button size="xs" onClick={() => setAllocating(s)}>Allocate</Button></Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </Table.ScrollContainer>
      {allocating && <MapModal integ={integ} type={type} preset={{ kind: allocating.kind, value: allocating.value, firstSeen: allocating.first_seen }} onClose={() => setAllocating(null)} />}
    </>
  );
}

interface SourceCall {
  id: number; call_ref: string; sip_call_id: string | null; login: string | null; turret: string | null; local_extension: string | null;
  remote_extension: string | null; direction: string | null; last_state: string | null; start_time: string; end_time: string | null;
  recording_id: number | null; match_rule: string | null; events: number;
}

function CallsTab({ integ }: { integ: Integration }) {
  const [status, setStatus] = useState('all');
  const { data, isLoading } = useQuery({
    queryKey: ['source-calls', integ.id, status],
    queryFn: () => api.get<{ calls: SourceCall[]; cursor: string | null; statusDetail: string | null }>(`/api/integrations/${integ.id}/calls${status === 'all' ? '' : `?status=${status}`}`),
    refetchInterval: 5000,
  });
  if (isLoading) return <Loading />;
  return (
    <>
      <Group justify="space-between" mb="sm">
        <Text size="sm" c="dimmed">{data?.statusDetail || 'Calls reported by this integration and the recording each was matched to.'}{data?.cursor ? ` · last event ${dateTime(data.cursor)}` : ''}</Text>
        <SegmentedControl size="xs" value={status} onChange={setStatus} data={[{ value: 'all', label: 'All' }, { value: 'matched', label: 'Matched' }, { value: 'unmatched', label: 'No recording yet' }]} />
      </Group>
      <Table.ScrollContainer minWidth={900}>
        <Table>
          <Table.Thead><Table.Tr><Table.Th>Started</Table.Th><Table.Th>Call ref</Table.Th><Table.Th>Login / turret</Table.Th><Table.Th>Extensions</Table.Th><Table.Th>State</Table.Th><Table.Th>Recording</Table.Th></Table.Tr></Table.Thead>
          <Table.Tbody>
            {data?.calls.length === 0 && <Table.Tr><Table.Td colSpan={6}><Text c="dimmed" ta="center" py="md">No calls reported yet</Text></Table.Td></Table.Tr>}
            {data?.calls.map((c) => (
              <Table.Tr key={c.id}>
                <Table.Td><Text size="sm">{dateTime(c.start_time)}</Text></Table.Td>
                <Table.Td className="mono"><Text size="sm">{c.call_ref}</Text></Table.Td>
                <Table.Td><Text size="sm">{c.login || '—'}</Text><Text size="xs" c="dimmed">{c.turret}</Text></Table.Td>
                <Table.Td className="mono"><Text size="sm">{c.local_extension || '—'} → {c.remote_extension || '—'}</Text></Table.Td>
                <Table.Td><Text size="sm">{c.last_state}</Text><Text size="xs" c="dimmed">{c.events} event(s){c.end_time ? '' : ' · in progress'}</Text></Table.Td>
                <Table.Td>{c.recording_id
                  ? <Group gap={6}><Anchor component={Link} to={`/recordings/${c.recording_id}`} size="sm">Open</Anchor><Badge size="xs" variant="light">{c.match_rule}</Badge></Group>
                  : <Badge size="sm" color="orange" variant="light">no recording yet</Badge>}</Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </Table.ScrollContainer>
    </>
  );
}

export function IntegrationDetailPage() {
  const id = Number(useParams().id);
  const [params] = useSearchParams();
  const qc = useQueryClient();
  const types = useIntegrationTypes();
  const { data: integ, isLoading, error } = useQuery({ queryKey: ['integration', id], queryFn: () => api.get<Integration>(`/api/integrations/${id}`) });
  const unmapped = useQuery({ queryKey: ['unmapped', id], queryFn: () => api.get<{ unmapped: Sighting[] }>(`/api/integrations/${id}/unmapped`) });
  const [retiring, setRetiring] = useState(false);
  const toggle = useMutation({
    mutationFn: (enabled: boolean) => api.patch(`/api/integrations/${id}`, { enabled }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['integration', id] }); qc.invalidateQueries({ queryKey: ['integrations'] }); },
    onError: notifyError,
  });
  if (isLoading || types.isLoading) return <Loading />;
  if (error || !integ) return <ErrorAlert error={error} />;
  const type = types.data!.types.find((t) => t.key === integ.type)!;
  const nUnmapped = unmapped.data?.unmapped.length || 0;
  const importable = !!type.importer;

  return (
    <>
      <Button variant="subtle" size="xs" mb="sm" component={Link} to="/integrations" leftSection={<IconArrowLeft size={14} />}>All integrations</Button>
      <Card withBorder mb="md">
        <Group justify="space-between" align="flex-start">
          <div>
            <Group gap="xs"><Title order={3}>{integ.name}</Title><Badge variant="light">{type.label}</Badge></Group>
            <Text size="sm" c="dimmed">{type.description}</Text>
            <Text size="sm" mt={4}>Serves <b>{integ.org_unit_name}</b>{importable ? ` · import server: ${integ.importer_name || 'none'}` : ''}{type.pool ? ` · ${integ.endpoints.length} server${integ.endpoints.length === 1 ? '' : 's'}, ${integ.pool_mode.replace('_', ' ')}` : ''}{integ.type === 'bt_wba' ? (integ.metadata_for_name ? ` · enriches ${integ.metadata_for_name}` : ' · not assigned to a SIPREC integration') : ''}{(integ.type === 'sip' || integ.type === 'bt_siprec') && integ.metadata_from ? ` · WBA metadata from ${integ.metadata_from}` : ''}</Text>
          </div>
          <Stack gap={6} align="flex-end">
            <Badge size="lg" color={HEALTH_COLOR[integ.health.state]} variant="light">{integ.health.label}</Badge>
            <Switch label="Enabled" checked={integ.enabled} disabled={!!integ.retired_at} onChange={(e) => toggle.mutate(e.currentTarget.checked)} />
            {!integ.retired_at && (
              <Menu position="bottom-end">
                <Menu.Target><Button size="xs" variant="subtle" color="gray" rightSection={<IconDots size={14} />}>More</Button></Menu.Target>
                <Menu.Dropdown>
                  <Menu.Item color="red" leftSection={<IconTrash size={14} />} onClick={() => setRetiring(true)}>
                    {(integ.recordings || 0) > 0 ? 'Retire integration…' : 'Delete integration…'}
                  </Menu.Item>
                </Menu.Dropdown>
              </Menu>
            )}
          </Stack>
        </Group>
      </Card>
      {integ.retired_at && <RetiredBanner integ={integ} />}
      {retiring && <RetireModal integ={integ} onClose={() => setRetiring(false)} />}
      <Card withBorder>
        <Tabs defaultValue={params.get('tab') || (integ.type === 'bt_wba' ? 'calls' : importable ? 'import' : 'identities')}>
          <Tabs.List mb="md">
            {importable && <Tabs.Tab value="import">Import</Tabs.Tab>}
            <Tabs.Tab value="identities">Identities</Tabs.Tab>
            <Tabs.Tab value="unmapped" rightSection={nUnmapped ? <Badge size="xs" color="orange" circle>{nUnmapped}</Badge> : null}>Unmapped</Tabs.Tab>
            {integ.type === 'bt_wba' && <Tabs.Tab value="calls">Calls</Tabs.Tab>}
            {integ.type === 'cisco_cucm' && <Tabs.Tab value="cdr">CDR</Tabs.Tab>}
            <Tabs.Tab value="fields">Custom fields</Tabs.Tab>
            {type.pool && <Tabs.Tab value="servers">Servers ({integ.endpoints.length})</Tabs.Tab>}
            {integ.routers && <Tabs.Tab value="routers" rightSection={!integ.routers.some((r) => r.enabled && r.mode === 'active' && r.online) || integ.recording === null || integ.recording?.inService === 0 ? <Badge size="xs" color="red" circle>!</Badge> : null}>Routers &amp; loggers</Tabs.Tab>}
            <Tabs.Tab value="settings">Settings</Tabs.Tab>
          </Tabs.List>
          {importable && <Tabs.Panel value="import"><ImportTab integ={integ} type={type} /></Tabs.Panel>}
          <Tabs.Panel value="identities"><IdentitiesTab integ={integ} type={type} /></Tabs.Panel>
          <Tabs.Panel value="unmapped"><UnmappedTab integ={integ} type={type} /></Tabs.Panel>
          {integ.type === 'bt_wba' && <Tabs.Panel value="calls"><CallsTab integ={integ} /></Tabs.Panel>}
          {integ.type === 'cisco_cucm' && <Tabs.Panel value="cdr"><CdrTab integ={integ} /></Tabs.Panel>}
          <Tabs.Panel value="fields"><CustomFieldsTab integ={integ} /></Tabs.Panel>
          {type.pool && <Tabs.Panel value="servers"><ServersTab integ={integ} type={type} /></Tabs.Panel>}
          {integ.routers && <Tabs.Panel value="routers"><RoutersTab integ={integ} /></Tabs.Panel>}
          <Tabs.Panel value="settings"><SettingsTab integ={integ} type={type} /></Tabs.Panel>
        </Tabs>
      </Card>
    </>
  );
}
