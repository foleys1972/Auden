import { ActionIcon, Alert, Badge, Button, Card, Code, CopyButton, Group, Menu, Modal, MultiSelect, NumberInput, SegmentedControl, Select, SimpleGrid, Stack, Table, Text, TextInput, Tooltip } from '@mantine/core';
import { modals } from '@mantine/modals';
import { IconCheck, IconCopy, IconDots, IconPlus } from '@tabler/icons-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { api } from '../api';
import type { Integration } from '../types';
import { Loading, OrgUnitSelect, notifyError, notifyOk } from '../components/common';
import { bytes, dateTime } from '../format';

interface RecorderRow {
  id: number; name: string; role: 'logger' | 'router' | 'importer' | 'oversight' | 'transcriber' | 'reviewer'; import_type: string | null; import_types?: string[] | null; group_id: number | null; group_name: string | null; mode: string; max_sessions: number; org_unit_id: number; org_unit_name: string; integration_id: number | null; integration_name: string | null;
  token_hint: string; enabled: boolean; last_seen_at: string | null; online: boolean; recordings: number; last_recording_at: string | null;
  status: { version?: string; activeCalls?: number; spoolSessions?: number; spoolBytes?: number; uploadErrors?: number; sipListening?: string; address?: string };
  imports?: { id: number; name: string; type: string; status: string }[];
  /** routers: the integrations it is dedicated to; empty = shared (takes every integration's calls) */
  router_integrations?: { id: number; name: string; type: string }[];
}

/** Shows a new token exactly once, with the recorder.json to paste on the recorder server. */
export function TokenModal({ name, token, role, onClose }: { name: string; token: string; role?: string; onClose: () => void }) {
  const file = role === 'importer' ? 'importer' : role === 'oversight' ? 'oversight' : 'recorder';
  const json = role === 'importer'
    ? JSON.stringify({ consoleUrl: window.location.origin, token, spoolDir: 'spool', maxParallel: 2 }, null, 2)
    : role === 'oversight'
      ? JSON.stringify({ consoleUrl: window.location.origin, token }, null, 2)
      : JSON.stringify({ consoleUrl: window.location.origin, token, advertiseIp: '<this server’s IP the SBC / CUCM / routers can reach>', sipPort: 5060 }, null, 2);
  return (
    <Modal opened onClose={onClose} title={`Token for ${name}`} size="lg" closeOnClickOutside={false}>
      <Stack>
        <Alert color="yellow">This token is shown <b>once</b>. Copy it now — only its last 4 characters are kept. If it is lost, rotate it.</Alert>
        <Text size="sm"><b>Auden app:</b> paste the token in the node's Console section (or register the node from the app instead, which needs no copying). The file below is only for nodes run from source.</Text>
        <CopyButton value={token}>{({ copied, copy }) => <Button variant="light" size="xs" onClick={copy} leftSection={copied ? <IconCheck size={14} /> : <IconCopy size={14} />}>{copied ? 'Token copied' : 'Copy token only'}</Button>}</CopyButton>
        {role === 'importer'
          ? <Text size="sm">Save this on the import server as <code>importer\importer.json</code> and run <code>node importer\index.js</code>. Then assign integrations to it on their Import tab.</Text>
          : role === 'oversight'
            ? <Text size="sm">In Auden Oversight, open Settings → Auden Capture and paste the token, or let Oversight ask to join instead (no copying). To have it write transcripts, set Transcription to Auden Oversight under Settings → Archiving &amp; speech.</Text>
            : <Text size="sm">Save this on the server as <code>recorder\recorder.json</code> and run <code>node recorder\index.js</code> (logger), or on a separate router server as <code>router\router.json</code> and run <code>node router\index.js</code> (router):</Text>}
        <Code block>{json}</Code>
        <Group justify="space-between">
          <CopyButton value={json}>{({ copied, copy }) => <Button variant="light" onClick={copy} leftSection={copied ? <IconCheck size={14} /> : <IconCopy size={14} />}>{copied ? 'Copied' : `Copy ${file}.json`}</Button>}</CopyButton>
          <Button onClick={onClose}>I have saved it</Button>
        </Group>
      </Stack>
    </Modal>
  );
}

function RecorderModal({ rec, onClose, onToken }: { rec?: RecorderRow; onClose: () => void; onToken: (name: string, token: string, role: string) => void }) {
  const qc = useQueryClient();
  const ints = useQuery({ queryKey: ['integrations'], queryFn: () => api.get<{ integrations: Integration[] }>('/api/integrations') });
  const groups = useQuery({ queryKey: ['topology'], queryFn: () => api.get<{ groups: { id: number; name: string }[]; sourceIntegrations: { id: number; name: string; type: string }[] }>('/api/topology') });
  const assigned = rec?.router_integrations || [];
  const [alloc, setAlloc] = useState<'shared' | 'dedicated'>(assigned.length ? 'dedicated' : 'shared');
  const [routerInts, setRouterInts] = useState<string[]>(assigned.map((i) => String(i.id)));
  // integrations whose calls come in through a router; keep any already assigned in the list
  const sourceInts = [...(groups.data?.sourceIntegrations || []), ...assigned.filter((a) => !(groups.data?.sourceIntegrations || []).some((x) => x.id === a.id))];
  const [f, setF] = useState({
    name: rec?.name || '', orgUnitId: rec ? String(rec.org_unit_id) : null as string | null, integrationId: rec?.integration_id ? String(rec.integration_id) : null as string | null,
    role: rec?.role || 'logger', importTypes: managerTypes(rec), groupId: rec?.group_id ? String(rec.group_id) : null as string | null, maxSessions: rec?.max_sessions ?? 500,
  });
  const m = useMutation({
    mutationFn: () => {
      const { importTypes, ...rest } = f;
      const body = { ...rest, orgUnitId: Number(f.orgUnitId), integrationId: f.integrationId ? Number(f.integrationId) : null, groupId: f.groupId ? Number(f.groupId) : null,
        ...(f.role === 'importer' ? { importTypes } : {}),
        ...(f.role === 'router' ? { integrationIds: alloc === 'dedicated' ? routerInts.map(Number) : [] } : {}) };
      return rec ? api.patch(`/api/recorders/${rec.id}`, body) : api.post<{ id: number; token: string }>('/api/recorders', body);
    },
    onSuccess: (r: any) => { qc.invalidateQueries({ queryKey: ['recorders'] }); onClose(); if (r && r.token) onToken(f.name, r.token, f.role); else notifyOk('Saved'); },
  });
  return (
    <Modal opened onClose={onClose} title={rec ? `Edit ${rec.name}` : 'Register a recorder node'}>
      <Stack>
        {!rec && (
          <Select label="Role" allowDeselect={false} value={f.role} onChange={(v) => setF({ ...f, role: v as 'logger' | 'router' | 'importer' | 'oversight' })}
            data={[{ value: 'logger', label: 'Logger — captures calls' }, { value: 'router', label: 'Router — places new calls on loggers (no media)' },
              { value: 'importer', label: 'Import manager — Zoom, Teams, Genesys or Bloomberg, as you choose' },
              { value: 'oversight', label: 'Auden Oversight — reviews calls and writes their transcripts' }]} />
        )}
        <TextInput label="Name" required placeholder={f.role === 'router' ? 'e.g. lon-router-a' : f.role === 'importer' ? 'e.g. lon-import-1' : f.role === 'oversight' ? 'e.g. lon-oversight-1' : 'e.g. lon-logger-a'} value={f.name} onChange={(e) => setF({ ...f, name: e.currentTarget.value })} />
        {f.role === 'importer' && (
          <MultiSelect label="Can import" required placeholder="Choose one or more" value={f.importTypes}
            description="One manager can import several integrations. Choose the types it may handle, then assign the actual integrations on each Import tab."
            data={IMPORT_MANAGERS.map((m) => ({ value: m.value, label: m.label }))}
            onChange={(v) => setF({ ...f, importTypes: v })} />
        )}
        {f.role === 'logger' && (
          <Group grow>
            <Select label="Recording group" clearable placeholder="none" value={f.groupId} onChange={(v) => setF({ ...f, groupId: v })}
              data={(groups.data?.groups || []).map((g) => ({ value: String(g.id), label: g.name }))} description="Routers place calls only on loggers in a group" />
            <NumberInput label="Capacity (concurrent calls)" description="The lowest of this, the recording group's Calls per logger and what the audio port range holds applies" min={1} max={10000} value={f.maxSessions} onChange={(v) => setF({ ...f, maxSessions: Number(v) || 1 })} />
          </Group>
        )}
        {f.role === 'router' && (
          <Stack gap={6}>
            <Text size="sm" fw={500}>Takes calls from</Text>
            <SegmentedControl value={alloc} onChange={(v) => setAlloc(v as 'shared' | 'dedicated')}
              data={[{ value: 'shared', label: 'All integrations (shared)' }, { value: 'dedicated', label: 'Selected integrations (dedicated)' }]} />
            <Text size="xs" c="dimmed">{alloc === 'shared'
              ? 'A shared router serves every integration that has no routers of its own. Small sites use one shared pair for everything.'
              : 'A dedicated router takes calls only from these integrations. Calls from any other source are refused.'}</Text>
            {alloc === 'dedicated' && (
              <MultiSelect label="Integrations" required searchable placeholder="Choose integrations" value={routerInts} onChange={setRouterInts}
                data={sourceInts.map((i) => ({ value: String(i.id), label: i.name }))} />
            )}
          </Stack>
        )}
        <OrgUnitSelect label="Site / org unit" description={f.role === 'importer' ? 'Who can manage this server. Imported items belong to their integration’s org unit unless a person is matched' : f.role === 'transcriber' ? 'Who can manage this server. Transcripts are stored on the recordings, which keep their own org unit' : 'Calls from this recorder belong here unless a person is matched'} required value={f.orgUnitId} onChange={(v) => setF({ ...f, orgUnitId: v })} allowDeselect={false} />
        {f.role === 'logger' && <Select label="Default source integration" description="Used when a call arrives without a router (direct from an SBC): whose identity mappings find the person" clearable
          data={(ints.data?.integrations || []).map((i) => ({ value: String(i.id), label: i.name }))} value={f.integrationId} onChange={(v) => setF({ ...f, integrationId: v })} />}
        {m.error && <Alert color="red">{(m.error as Error).message}</Alert>}
        <Group justify="flex-end"><Button variant="default" onClick={onClose}>Cancel</Button><Button onClick={() => m.mutate()} loading={m.isPending} disabled={!f.name.trim() || !f.orgUnitId || (f.role === 'importer' && !f.importTypes.length) || (f.role === 'router' && alloc === 'dedicated' && !routerInts.length)}>{rec ? 'Save' : 'Register'}</Button></Group>
      </Stack>
    </Modal>
  );
}

export interface JoinRequest {
  id: number; role: 'logger' | 'router' | 'importer' | 'oversight' | 'transcriber' | 'reviewer'; name: string; hostname: string | null; advertise_ip: string | null; local_ips: string[];
  source_ip: string | null; app_version: string | null; code: string; status: 'pending' | 'approved' | 'rejected' | 'collected' | 'cancelled';
  reason: string | null; requested_at: string; decided_at: string | null; collected_at: string | null; recorder_id: number | null;
  decided_by_name: string | null; recorder_name: string | null;
}
export const useJoinRequests = () => useQuery({ queryKey: ['join-requests'], queryFn: () => api.get<{ requests: JoinRequest[] }>('/api/recorders/join-requests'), refetchInterval: 10000 });

const ROLE_LABEL = { logger: 'Logger', router: 'Router', importer: 'Import manager', oversight: 'Auden Oversight', transcriber: 'Auden Transcription (retired)', reviewer: 'Auden Oversight' } as const;

export const IMPORT_MANAGERS = [
  { value: 'zoom', label: 'Zoom' },
  { value: 'ms_teams', label: 'Microsoft Teams' },
  { value: 'genesys_cloud', label: 'Genesys Cloud' },
  { value: 'bloomberg', label: 'Bloomberg' },
] as const;

export const managerTypes = (r?: { import_types?: string[] | null; import_type?: string | null } | null) =>
  (r?.import_types && r.import_types.length ? r.import_types : (r?.import_type ? [r.import_type] : []));

export const importManagerLabel = (types?: string[] | string | null) => {
  const list = Array.isArray(types) ? types : (types ? [types] : []);
  const names = list.map((t) => IMPORT_MANAGERS.find((m) => m.value === t)?.label || t);
  return names.length ? names.join(', ') : 'Import manager';
};

/** Approve a join request: where the node belongs. The app collects its token itself. */
function ApproveModal({ req: j, onClose }: { req: JoinRequest; onClose: () => void }) {
  const qc = useQueryClient();
  const topo = useQuery({ queryKey: ['topology'], queryFn: () => api.get<{ groups: { id: number; name: string }[]; sourceIntegrations: { id: number; name: string }[] }>('/api/topology') });
  const [f, setF] = useState({ name: j.name, orgUnitId: null as string | null, groupId: null as string | null, maxSessions: 500, importTypes: [] as string[] });
  const [alloc, setAlloc] = useState<'shared' | 'own'>('shared');
  const [ints, setInts] = useState<string[]>([]);
  const m = useMutation({
    mutationFn: () => api.post(`/api/recorders/join-requests/${j.id}/approve`, {
      name: f.name.trim(), orgUnitId: Number(f.orgUnitId),
      ...(j.role === 'logger' ? { groupId: f.groupId ? Number(f.groupId) : null, maxSessions: f.maxSessions } : {}),
      ...(j.role === 'router' ? { integrationIds: alloc === 'own' ? ints.map(Number) : [] } : {}),
      ...(j.role === 'importer' ? { importTypes: f.importTypes } : {}),
    }),
    onSuccess: () => { notifyOk(`${f.name} approved — it connects by itself in a few seconds`); ['join-requests', 'recorders', 'topology'].forEach((k) => qc.invalidateQueries({ queryKey: [k] })); onClose(); },
  });
  return (
    <Modal opened onClose={onClose} title={`Approve ${ROLE_LABEL[j.role].toLowerCase()} ${j.name}`}>
      <Stack>
        <Alert color="blue" variant="light">
          Check that the Auden app on <b>{j.hostname || j.source_ip}</b> shows the code <b className="mono">{j.code}</b> before you approve.
        </Alert>
        <TextInput label="Name in the console" required value={f.name} onChange={(e) => setF({ ...f, name: e.currentTarget.value })} />
        <OrgUnitSelect label="Site / org unit" required value={f.orgUnitId} onChange={(v) => setF({ ...f, orgUnitId: v })} allowDeselect={false} />
        {j.role === 'logger' && (
          <>
            <Select label="Recording group" placeholder="Choose the group it records for" clearable value={f.groupId} onChange={(v) => setF({ ...f, groupId: v })}
              data={(topo.data?.groups || []).map((g) => ({ value: String(g.id), label: g.name }))} description="Routers place calls only on loggers in a group" />
            <NumberInput label="Capacity (concurrent calls)" min={1} max={10000} value={f.maxSessions} onChange={(v) => setF({ ...f, maxSessions: Number(v) || 1 })} />
          </>
        )}
        {j.role === 'router' && (
          <Stack gap={6}>
            <SegmentedControl value={alloc} onChange={(v) => setAlloc(v as 'shared' | 'own')}
              data={[{ value: 'shared', label: 'Shared router' }, { value: 'own', label: 'For chosen integrations' }]} />
            {alloc === 'own' && <MultiSelect label="Integrations" required value={ints} onChange={setInts} searchable
              data={(topo.data?.sourceIntegrations || []).map((i) => ({ value: String(i.id), label: i.name }))} />}
          </Stack>
        )}
        {j.role === 'importer' && (
          <MultiSelect label="Can import" required placeholder="Choose one or more" value={f.importTypes}
            description="Choose every type this manager may import. You assign the actual integrations afterwards, and one manager can take more than one."
            data={IMPORT_MANAGERS.map((m) => ({ value: m.value, label: m.label }))}
            onChange={(v) => setF({ ...f, importTypes: v })} />
        )}
        {(j.role === 'oversight' || j.role === 'transcriber' || j.role === 'reviewer') && <Text size="xs" c="dimmed">Auden Oversight will read calls and chats from this console for review after you approve it, and take transcription jobs when Transcription is set to Auden Oversight under Settings → Archiving & speech. The audio stays in the archive.</Text>}
        {m.error && <Alert color="red">{(m.error as Error).message}</Alert>}
        <Group justify="flex-end"><Button variant="default" onClick={onClose}>Cancel</Button>
          <Button onClick={() => m.mutate()} loading={m.isPending} disabled={!f.name.trim() || !f.orgUnitId || (j.role === 'importer' && !f.importTypes.length) || (j.role === 'router' && alloc === 'own' && !ints.length)}>Approve</Button></Group>
      </Stack>
    </Modal>
  );
}

/** Auden Oversight on the Integrations tab, whether or not it has joined yet. */
export function AudenProducts() {
  const joins = useJoinRequests();
  const { data } = useQuery({ queryKey: ['recorders'], queryFn: () => api.get<{ recorders: RecorderRow[] }>('/api/recorders'), refetchInterval: 15000 });
  const [approve, setApprove] = useState<JoinRequest | null>(null);
  const consoleAddress = window.location.origin;
  const products: { roles: string[]; title: string; blurb: string }[] = [
    {
      roles: ['oversight', 'reviewer', 'transcriber'],
      title: 'Auden Oversight',
      blurb: `Reviews calls and chats from this archive and writes their transcripts into it. The audio stays here. In Auden Oversight, enter ${consoleAddress} and choose Connect. Its request appears here.`,
    },
  ];
  return (
    <>
      <SimpleGrid cols={{ base: 1, sm: 2 }} mb="md">
        {products.map((p) => {
          const nodes = (data?.recorders || []).filter((r) => p.roles.includes(r.role));
          const pending = (joins.data?.requests || []).filter((j) => p.roles.includes(j.role) && j.status === 'pending');
          const online = nodes.some((n) => n.enabled && n.online);
          const status = online ? 'Connected' : pending.length ? 'Waiting for approval' : nodes.length ? 'Offline' : 'Not connected';
          const color = online ? 'green' : pending.length ? 'orange' : 'gray';
          return (
            <Card key={p.title} withBorder>
              <Group justify="space-between" mb={4} wrap="nowrap">
                <Text fw={600}>{p.title}</Text>
                <Badge color={color} variant="light">{status}</Badge>
              </Group>
              <Text size="sm" c="dimmed">{p.blurb}</Text>
              {nodes.map((n) => (
                <Text key={n.id} size="sm" mt={6}>{n.name} · {n.org_unit_name} · {n.enabled && n.online ? 'online' : 'offline'}</Text>
              ))}
              {pending.map((j) => (
                <Group key={j.id} justify="space-between" mt="xs" wrap="nowrap">
                  <Text size="sm">{j.name} · code <span className="mono">{j.code}</span>{j.source_ip ? ` · from ${j.source_ip}` : ''}</Text>
                  <Button size="xs" onClick={() => setApprove(j)}>Approve…</Button>
                </Group>
              ))}
            </Card>
          );
        })}
      </SimpleGrid>
      {approve && <ApproveModal req={approve} onClose={() => setApprove(null)} />}
    </>
  );
}

export const isImportedType = (type: string) => IMPORT_MANAGERS.some((m) => m.value === type);

/** Choose which integrations this manager pulls. One integration stays on one manager. */
function AssignImports({ node }: { node: RecorderRow }) {
  const qc = useQueryClient();
  const ints = useQuery({ queryKey: ['integrations'], queryFn: () => api.get<{ integrations: Integration[] }>('/api/integrations') });
  const allowed = managerTypes(node);
  const assigned = (node.imports || []).map((i) => String(i.id));
  const choices = (ints.data?.integrations || []).filter((i) => !i.retired_at && isImportedType(i.type) && (allowed.length === 0 || allowed.includes(i.type) || assigned.includes(String(i.id))));
  const [selected, setSelected] = useState<string[]>(assigned);
  useEffect(() => setSelected(assigned), [assigned.join(',')]);
  const same = selected.slice().sort().join() === assigned.slice().sort().join();
  const save = useMutation({
    mutationFn: async () => {
      const current = new Set(assigned);
      const next = new Set(selected);
      const ops: Promise<unknown>[] = [];
      for (const id of next) if (!current.has(id)) ops.push(api.patch(`/api/integrations/${id}`, { importerId: node.id }));
      for (const id of current) if (!next.has(id)) ops.push(api.patch(`/api/integrations/${id}`, { importerId: null }));
      await Promise.all(ops);
    },
    onSuccess: () => {
      notifyOk('Imports updated');
      qc.invalidateQueries({ queryKey: ['recorders'] });
      qc.invalidateQueries({ queryKey: ['integrations'] });
    },
    onError: notifyError,
  });
  return (
    <Stack gap={6} mt="sm">
      <MultiSelect label="Integrations this manager imports" placeholder={choices.length ? 'Choose one or more' : 'No matching integration yet'}
        description={allowed.length
          ? 'An integration is given to one manager. Choosing one that another manager already imports moves it here, so the same meeting is not downloaded twice.'
          : 'This manager is not limited to one type. Choose the integrations it imports. An integration stays on one manager, so two managers do not download the same meetings.'}
        data={choices.map((i) => ({ value: String(i.id), label: i.importer_id && i.importer_id !== node.id ? `${i.name} (moves from ${i.importer_name || 'another manager'})` : i.name }))}
        value={selected} onChange={setSelected} searchable clearable disabled={!choices.length} />
      <Text size="xs" c="dimmed">A second upload of an item already archived is kept as the first copy. Each item is stored once, under the platform’s own id.</Text>
      {save.error ? <Alert color="red">{(save.error as Error).message}</Alert> : null}
      <Group justify="flex-end"><Button size="xs" onClick={() => save.mutate()} loading={save.isPending} disabled={same}>Save</Button></Group>
    </Stack>
  );
}

/** One card per import manager, with the integrations the admin has given it. */
export function ImportManagers() {
  const { data } = useQuery({ queryKey: ['recorders'], queryFn: () => api.get<{ recorders: RecorderRow[] }>('/api/recorders'), refetchInterval: 15000 });
  const managers = (data?.recorders || []).filter((r) => r.role === 'importer');
  if (!managers.length) {
    return (
      <Card withBorder mb="md">
        <Text fw={600}>Import managers</Text>
        <Text size="sm" c="dimmed" mt={4}>None registered. Register one under Recorders, choose Zoom, Teams, Genesys or Bloomberg, then assign the integrations here.</Text>
      </Card>
    );
  }
  return (
    <SimpleGrid cols={{ base: 1, sm: 2 }} mb="md">
      {managers.map((n) => (
        <Card key={n.id} withBorder>
          <Group justify="space-between" mb={4} wrap="nowrap">
            <Text fw={600}>{n.name}</Text>
            <Badge color={n.enabled && n.online ? 'green' : 'gray'} variant="light">{n.enabled && n.online ? 'Connected' : 'Offline'}</Badge>
          </Group>
          <Text size="sm" c="dimmed">{importManagerLabel(managerTypes(n))} · {n.org_unit_name}</Text>
          <AssignImports node={n} />
        </Card>
      ))}
    </SimpleGrid>
  );
}

/** Servers that asked to join from the SIPRec Node app, waiting for an admin. */
export function JoinRequests() {
  const qc = useQueryClient();
  const { data } = useJoinRequests();
  const [approve, setApprove] = useState<JoinRequest | null>(null);
  const pending = (data?.requests || []).filter((j) => j.status === 'pending');
  const recent = (data?.requests || []).filter((j) => j.status !== 'pending').slice(0, 5);
  const reject = (j: JoinRequest) => modals.openConfirmModal({
    title: `Reject ${j.name}?`, labels: { confirm: 'Reject', cancel: 'Cancel' }, confirmProps: { color: 'red' },
    children: <Text size="sm">The app on {j.hostname || j.source_ip} is told it was rejected. It can ask again.</Text>,
    onConfirm: () => api.post(`/api/recorders/join-requests/${j.id}/reject`, {}).then(() => { notifyOk('Rejected'); qc.invalidateQueries({ queryKey: ['join-requests'] }); }).catch(notifyError),
  });
  return (
    <Card withBorder mb="md">
      <Group justify="space-between" mb={4}>
        <Group gap="xs"><Text fw={600}>Join requests</Text>{pending.length > 0 && <Badge color="orange">{pending.length} waiting</Badge>}</Group>
      </Group>
      <Text size="sm" c="dimmed" mb="sm">
        To add a logger, router or import server: install the Auden app on the new server, add a node, and enter this console’s address (<span className="mono">{window.location.host}</span>).
        Its request appears here. Approve it and it connects by itself — no token to copy. Auden Oversight asks to join from its own Settings in the same way.
      </Text>
      {!pending.length && <Text size="sm" c="dimmed">No server is waiting to join.</Text>}
      {pending.length > 0 && (
        <Table.ScrollContainer minWidth={750}>
          <Table>
            <Table.Thead><Table.Tr><Table.Th>Server</Table.Th><Table.Th>Role</Table.Th><Table.Th>Code</Table.Th><Table.Th>Addresses</Table.Th><Table.Th>Asked</Table.Th><Table.Th /></Table.Tr></Table.Thead>
            <Table.Tbody>
              {pending.map((j) => (
                <Table.Tr key={j.id}>
                  <Table.Td><Text size="sm" fw={500}>{j.name}</Text><Text size="xs" c="dimmed">{j.hostname || 'host name not given'}{j.app_version ? ` · v${j.app_version}` : ''}</Text></Table.Td>
                  <Table.Td><Badge variant="outline" size="sm">{ROLE_LABEL[j.role]}</Badge></Table.Td>
                  <Table.Td><Text fw={700} className="mono">{j.code}</Text></Table.Td>
                  <Table.Td><Text size="xs" className="mono">from {j.source_ip || '?'}{j.advertise_ip ? ` · advertises ${j.advertise_ip}` : ''}</Text></Table.Td>
                  <Table.Td><Text size="xs" c="dimmed">{dateTime(j.requested_at)}</Text></Table.Td>
                  <Table.Td><Group gap={4} justify="flex-end" wrap="nowrap">
                    <Button size="xs" onClick={() => setApprove(j)}>Approve…</Button>
                    <Button size="xs" variant="subtle" color="red" onClick={() => reject(j)}>Reject</Button>
                  </Group></Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </Table.ScrollContainer>
      )}
      {recent.length > 0 && (
        <Text size="xs" c="dimmed" mt="sm">Recently: {recent.map((j) => `${j.name} ${j.status === 'collected' ? 'joined' : j.status === 'approved' ? 'approved (not connected yet)' : j.status}${j.decided_by_name ? ` by ${j.decided_by_name}` : ''}`).join(' · ')}</Text>
      )}
      {approve && <ApproveModal req={approve} onClose={() => setApprove(null)} />}
    </Card>
  );
}

export function RecordersTab() {
  const qc = useQueryClient();
  const [modal, setModal] = useState<null | { rec?: RecorderRow }>(null);
  const [token, setToken] = useState<null | { name: string; token: string; role?: string }>(null);
  const { data, isLoading } = useQuery({ queryKey: ['recorders'], queryFn: () => api.get<{ recorders: RecorderRow[] }>('/api/recorders'), refetchInterval: 15000 });
  const patch = (r: RecorderRow, body: object, msg: string) => api.patch(`/api/recorders/${r.id}`, body).then(() => { notifyOk(msg); qc.invalidateQueries({ queryKey: ['recorders'] }); }).catch(notifyError);
  const rotate = (r: RecorderRow) => modals.openConfirmModal({
    title: `Rotate the token for ${r.name}?`, labels: { confirm: 'Rotate', cancel: 'Cancel' },
    children: <Text size="sm">The old token stops working immediately. Recordings wait safely in the recorder’s spool until you update its recorder.json.</Text>,
    onConfirm: () => api.post<{ token: string }>(`/api/recorders/${r.id}/rotate-token`).then((x) => setToken({ name: r.name, token: x.token, role: r.role })).catch(notifyError),
  });
  if (isLoading) return <Loading />;
  return (
    <>
      <JoinRequests />
      <Group justify="space-between" mb="sm">
        <Text size="sm" c="dimmed">Recorder nodes receive SIPREC from the SBCs, keep calls in a local spool and upload them here. Calls are archived even when no metadata system knows about them.</Text>
        <Button size="xs" leftSection={<IconPlus size={14} />} onClick={() => setModal({})}>Register recorder</Button>
      </Group>
      <Card withBorder p={0}>
        <Table.ScrollContainer minWidth={1000}>
          <Table>
            <Table.Thead><Table.Tr><Table.Th>Node</Table.Th><Table.Th>Site / group</Table.Th><Table.Th>Source / imports</Table.Th><Table.Th>Status</Table.Th><Table.Th>Active calls</Table.Th><Table.Th>Spool</Table.Th><Table.Th>Recordings</Table.Th><Table.Th /></Table.Tr></Table.Thead>
            <Table.Tbody>
              {data?.recorders.length === 0 && <Table.Tr><Table.Td colSpan={8}><Text c="dimmed" ta="center" py="md">No recorders registered</Text></Table.Td></Table.Tr>}
              {data?.recorders.map((r) => (
                <Table.Tr key={r.id} c={r.enabled ? undefined : 'dimmed'}>
                  <Table.Td><Group gap={6}><Text size="sm" fw={500}>{r.name}</Text><Badge size="xs" variant="outline">{r.role === 'importer' ? importManagerLabel(managerTypes(r)) : ROLE_LABEL[r.role]}</Badge>{r.mode !== 'active' && <Badge size="xs" color="orange">{r.mode}</Badge>}</Group>
                    <Text size="xs" c="dimmed">token …{r.token_hint}{r.status.version ? ` · v${r.status.version}` : ''}</Text></Table.Td>
                  <Table.Td><Text size="sm">{r.org_unit_name}</Text><Text size="xs" c="dimmed">{r.role === 'logger' ? (r.group_name || 'no group') : r.role === 'importer' ? (managerTypes(r).length ? 'import manager' : 'older import server') : r.role === 'oversight' || r.role === 'reviewer' ? 'review and transcription' : r.role === 'transcriber' ? 'transcription (retired)' : (r.router_integrations || []).length ? 'dedicated' : 'shared'}</Text></Table.Td>
                  <Table.Td>{r.role === 'importer'
                    ? <Text size="sm">{(r.imports || []).map((i) => i.name).join(', ') || 'nothing assigned'}</Text>
                    : r.role === 'transcriber'
                      ? <Text size="sm">{r.status.sipListening || 'whisper'}</Text>
                      : r.role === 'reviewer' || r.role === 'oversight'
                      ? <Text size="sm">Auden Capture archive{r.status.sipListening ? ` · ${r.status.sipListening}` : ''}</Text>
                      : r.role === 'router'
                      ? <Text size="sm">{(r.router_integrations || []).map((i) => i.name).join(', ') || 'All integrations'}</Text>
                      : <Text size="sm">{r.integration_name || '—'}</Text>}</Table.Td>
                  <Table.Td>
                    {!r.enabled ? <Badge color="gray">disabled</Badge>
                      : r.online ? <Badge color="green" variant="light">online</Badge>
                        : <Badge color={r.last_seen_at ? 'red' : 'gray'} variant="light">{r.last_seen_at ? 'offline' : 'never connected'}</Badge>}
                    <Text size="xs" c="dimmed">{r.last_seen_at ? `seen ${dateTime(r.last_seen_at)}` : ''}{r.status.address ? ` from ${r.status.address}` : ''}</Text>
                  </Table.Td>
                  <Table.Td>{r.status.activeCalls ?? '—'}</Table.Td>
                  <Table.Td>
                    <Text size="sm" c={r.status.spoolSessions ? 'orange' : undefined}>{r.status.spoolSessions ?? 0} waiting · {bytes(r.status.spoolBytes ?? 0)}</Text>
                    {!!r.status.spoolSessions && !!r.status.uploadErrors && <Tooltip label="These recordings stay in the spool and are retried until the console accepts them"><Text size="xs" c="red">{r.status.uploadErrors} upload errors</Text></Tooltip>}
                  </Table.Td>
                  <Table.Td><Text size="sm">{r.recordings}</Text><Text size="xs" c="dimmed">{r.last_recording_at ? `last ${dateTime(r.last_recording_at)}` : ''}</Text></Table.Td>
                  <Table.Td>
                    <Menu position="bottom-end">
                      <Menu.Target><ActionIcon variant="subtle" aria-label={`Actions for ${r.name}`}><IconDots size={16} /></ActionIcon></Menu.Target>
                      <Menu.Dropdown>
                        <Menu.Item onClick={() => setModal({ rec: r })}>Edit</Menu.Item>
                        <Menu.Item onClick={() => rotate(r)}>Rotate token</Menu.Item>
                        {r.enabled ? <Menu.Item color="red" onClick={() => patch(r, { enabled: false }, 'Recorder disabled — its uploads are refused')}>Disable</Menu.Item>
                          : <Menu.Item onClick={() => patch(r, { enabled: true }, 'Recorder enabled')}>Enable</Menu.Item>}
                      </Menu.Dropdown>
                    </Menu>
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </Table.ScrollContainer>
      </Card>
      {modal && <RecorderModal rec={modal.rec} onClose={() => setModal(null)} onToken={(name, t, role) => setToken({ name, token: t, role })} />}
      {token && <TokenModal name={token.name} token={token.token} role={token.role} onClose={() => setToken(null)} />}
    </>
  );
}
