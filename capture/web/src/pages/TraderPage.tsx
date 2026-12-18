import {
  ActionIcon, Alert, Anchor, Badge, Button, Card, Group, Menu, Modal, SegmentedControl, Select, Stack, Table, Text, TextInput, Title, Tooltip,
} from '@mantine/core';
import { DateTimePicker } from '@mantine/dates';
import { modals } from '@mantine/modals';
import { IconArrowLeft, IconDots, IconPlus, IconSearch } from '@tabler/icons-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api } from '../api';
import type { IdentityMapping, IntegrationType, Trader } from '../types';
import { ErrorAlert, Loading, PageHeader, notifyError, notifyOk, options } from '../components/common';
import { dateTime, years } from '../format';
import { useIntegrationTypes } from './IntegrationsPage';
import { TraderModal } from './OrgPage';

interface TraderDetail extends Trader { org_path: string[]; can_manage: boolean; last_recording: string | null }

const LEAVE_REASONS = ['Resigned', 'Retired', 'Contract ended', 'Transferred to another entity', 'Dismissed', 'Other'];

/** Records that a person has left: ends their identities, keeps every recording searchable. */
function LeaverModal({ trader, currentIdentities, onClose }: { trader: TraderDetail; currentIdentities: number; onClose: () => void }) {
  const qc = useQueryClient();
  const [when, setWhen] = useState<Date | null>(new Date());
  const [reason, setReason] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [successor, setSuccessor] = useState<string | null>(null);
  const traders = useQuery({ queryKey: ['traders'], queryFn: () => api.get<{ traders: Trader[] }>('/api/org/traders') });
  const m = useMutation({
    mutationFn: () => api.post<{ identitiesEnded: number; recordingsRetained: number; handedOver: number; successor: string | null }>(`/api/org/traders/${trader.id}/retire`,
      { leftAt: when?.toISOString(), reason: [reason, note.trim()].filter(Boolean).join(' — '), successorId: successor ? Number(successor) : null }),
    onSuccess: (r) => {
      notifyOk(r.successor
        ? `${trader.display_name} recorded as a leaver — ${r.handedOver} extensions / identities handed over to ${r.successor}, ${r.recordingsRetained} recordings retained under ${trader.display_name}`
        : `${trader.display_name} recorded as a leaver — ${r.identitiesEnded} identities ended, ${r.recordingsRetained} recordings retained`);
      qc.invalidateQueries();
      onClose();
    },
  });
  return (
    <Modal opened onClose={onClose} title={`Record ${trader.display_name} as a leaver`}>
      <Stack>
        <Alert color="blue" variant="light">
          Their <b>{trader.recordings}</b> recordings stay searchable and are kept for their normal retention period (and longer if on legal hold).
          Their <b>{currentIdentities}</b> current identities end on the leaving date, so extensions and logins can be given to someone else.
        </Alert>
        <DateTimePicker label="Left on" required value={when} onChange={setWhen} maxDate={new Date()} />
        <Select label="Hand over their extensions to" placeholder="Nobody — just end them" searchable clearable value={successor} onChange={setSuccessor}
          description={currentIdentities ? `The ${currentIdentities} current extensions / identities move to this person from the leaving date. Calls before it stay with ${trader.display_name}.` : 'They have no current extensions or identities to hand over.'}
          disabled={!currentIdentities}
          data={options(traders.data?.traders.filter((t) => t.active && !t.left_at && t.id !== trader.id), (t) => t.id, (t) => `${t.display_name} (${t.login}) · ${t.org_unit_name}`)} />
        <Select label="Reason" data={LEAVE_REASONS} value={reason} onChange={setReason} clearable />
        <TextInput label="Note (optional)" value={note} onChange={(e) => setNote(e.currentTarget.value)} />
        {m.error && <Alert color="red">{(m.error as Error).message}</Alert>}
        <Group justify="flex-end"><Button variant="default" onClick={onClose}>Cancel</Button><Button color="orange" onClick={() => m.mutate()} loading={m.isPending} disabled={!when}>{successor ? 'Record leaver and hand over' : 'Record leaver'}</Button></Group>
      </Stack>
    </Modal>
  );
}
type Mapping = IdentityMapping & { can_manage: boolean };
interface IdentityList { identities: Mapping[]; canManage: boolean; integrations: { id: number; name: string; type: string; enabled: boolean }[] }

const kindLabel = (types: IntegrationType[] | undefined, type: string | undefined, kind: string) =>
  types?.find((t) => t.key === type)?.identityKinds.find((k) => k.key === kind)?.label || kind;

function AddIdentityModal({ trader, list, onClose }: { trader: TraderDetail; list: IdentityList; onClose: () => void }) {
  const qc = useQueryClient();
  const types = useIntegrationTypes();
  const [integrationId, setIntegrationId] = useState<string | null>(list.integrations.length === 1 ? String(list.integrations[0].id) : null);
  const integ = list.integrations.find((i) => String(i.id) === integrationId);
  const type = types.data?.types.find((t) => t.key === integ?.type);
  const [kind, setKind] = useState<string | null>(null);
  const [value, setValue] = useState('');
  const [when, setWhen] = useState<Date | null>(null);
  const m = useMutation({
    mutationFn: () => api.post('/api/identities', { traderId: trader.id, integrationId: Number(integrationId), kind, value, validFrom: when?.toISOString() }),
    onSuccess: () => { notifyOk('Identity added'); qc.invalidateQueries({ queryKey: ['trader-identities', trader.id] }); qc.invalidateQueries({ queryKey: ['integrations'] }); onClose(); },
  });
  return (
    <Modal opened onClose={onClose} title={`Add an identity for ${trader.display_name}`}>
      <Stack>
        <Select label="Integration" required data={list.integrations.map((i) => ({ value: String(i.id), label: `${i.name}${i.enabled ? '' : ' (disabled)'}` }))}
          value={integrationId} onChange={(v) => { setIntegrationId(v); setKind(null); }} allowDeselect={false} />
        {type && (
          <>
            <Select label="Identity type" required data={type.identityKinds.map((k) => ({ value: k.key, label: k.label }))} value={kind ?? type.identityKinds[0].key}
              onChange={setKind} allowDeselect={false} description={type.description} />
            <TextInput label="Value" required value={value} onChange={(e) => setValue(e.currentTarget.value)} data-autofocus
              placeholder={(kind ?? type.identityKinds[0].key) === 'extension' ? 'e.g. 1234' : ''} />
            <DateTimePicker label="Valid from" description="Leave empty for now. Set a past time to attribute earlier calls." clearable value={when} onChange={setWhen} maxDate={new Date()} />
          </>
        )}
        {m.error && <Alert color="red">{(m.error as Error).message}</Alert>}
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>Cancel</Button>
          <Button onClick={() => { if (!kind && type) setKind(type.identityKinds[0].key); m.mutate(); }} loading={m.isPending} disabled={!integrationId || !value.trim()}>Add</Button>
        </Group>
      </Stack>
    </Modal>
  );
}

function ReassignModal({ trader, mapping, onClose }: { trader: TraderDetail; mapping: Mapping; onClose: () => void }) {
  const qc = useQueryClient();
  const traders = useQuery({ queryKey: ['traders'], queryFn: () => api.get<{ traders: Trader[] }>('/api/org/traders') });
  const [to, setTo] = useState<string | null>(null);
  const [when, setWhen] = useState<Date | null>(null);
  const m = useMutation({
    mutationFn: () => api.post(`/api/identities/${mapping.id}/reassign`, { traderId: Number(to), at: when?.toISOString() }),
    onSuccess: () => { notifyOk('Reassigned'); qc.invalidateQueries({ queryKey: ['trader-identities'] }); onClose(); },
  });
  return (
    <Modal opened onClose={onClose} title={`Reassign ${mapping.value} (${mapping.integration_name})`}>
      <Stack>
        <Alert color="blue" variant="light">Calls before the change stay with {trader.display_name}; calls after it go to the new person.</Alert>
        <Select label="New owner" required searchable value={to} onChange={setTo}
          data={options(traders.data?.traders.filter((t) => t.active && t.id !== trader.id), (t) => t.id, (t) => `${t.display_name} (${t.login}) · ${t.org_unit_name}`)} />
        <DateTimePicker label="Change takes effect" description="Leave empty for now" clearable value={when} onChange={setWhen} maxDate={new Date()} />
        {m.error && <Alert color="red">{(m.error as Error).message}</Alert>}
        <Group justify="flex-end"><Button variant="default" onClick={onClose}>Cancel</Button><Button onClick={() => m.mutate()} loading={m.isPending} disabled={!to}>Reassign</Button></Group>
      </Stack>
    </Modal>
  );
}

export function TraderPage() {
  const id = Number(useParams().id);
  const nav = useNavigate();
  const qc = useQueryClient();
  const types = useIntegrationTypes();
  const [show, setShow] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [modal, setModal] = useState<null | 'add' | 'edit' | 'leaver' | { reassign: Mapping }>(null);
  const trader = useQuery({ queryKey: ['trader', id], queryFn: () => api.get<TraderDetail>(`/api/org/traders/${id}`) });
  const list = useQuery({ queryKey: ['trader-identities', id], queryFn: () => api.get<IdentityList>(`/api/identities?traderId=${id}`) });

  const groups = useMemo(() => {
    const rows = (list.data?.identities || [])
      .filter((m) => (show ?? (trader.data?.left_at ? 'all' : 'current')) === 'all' || !m.valid_to)
      .filter((m) => !q || `${m.value} ${m.integration_name} ${m.kind}`.toLowerCase().includes(q.toLowerCase()));
    const g = new Map<string, Mapping[]>();
    for (const m of rows) { const k = m.integration_name || ''; if (!g.has(k)) g.set(k, []); g.get(k)!.push(m); }
    return [...g.entries()];
  }, [list.data, show, q, trader.data]);

  if (trader.isLoading) return <Loading />;
  if (trader.error || !trader.data) return <ErrorAlert error={trader.error} />;
  const t = trader.data;
  const refresh = () => { qc.invalidateQueries({ queryKey: ['trader-identities', id] }); qc.invalidateQueries({ queryKey: ['integrations'] }); };
  const end = (m: Mapping) => modals.openConfirmModal({
    title: `End ${m.value} for ${t.display_name}?`, labels: { confirm: 'End now', cancel: 'Cancel' },
    children: <Text size="sm">New calls from {m.value} on {m.integration_name} will no longer be attributed to {t.display_name}. Past calls are unchanged.</Text>,
    onConfirm: () => api.post(`/api/identities/${m.id}/end`, {}).then(() => { notifyOk('Ended'); refresh(); }).catch(notifyError),
  });
  const del = (m: Mapping) => modals.openConfirmModal({
    title: `Delete ${m.value}?`, labels: { confirm: 'Delete', cancel: 'Cancel' }, confirmProps: { color: 'red' },
    children: <Text size="sm">Only for correcting a mistake — identities that have attributed calls can only be ended.</Text>,
    onConfirm: () => api.del(`/api/identities/${m.id}`).then(() => { notifyOk('Deleted'); refresh(); }).catch(notifyError),
  });
  const current = (list.data?.identities || []).filter((m) => !m.valid_to).length;
  const reinstate = () => modals.openConfirmModal({
    title: `Reinstate ${t.display_name}?`, labels: { confirm: 'Reinstate', cancel: 'Cancel' },
    children: <Text size="sm">Use this if they were recorded as a leaver by mistake or have rejoined. Their ended identities are not restored automatically — add them again if they are still free.</Text>,
    onConfirm: () => api.post(`/api/org/traders/${t.id}/reinstate`, {}).then(() => { notifyOk('Reinstated'); qc.invalidateQueries(); }).catch(notifyError),
  });

  return (
    <>
      <Button variant="subtle" size="xs" mb="sm" leftSection={<IconArrowLeft size={14} />} onClick={() => nav(-1)}>Back</Button>
      <PageHeader title={t.display_name}
        description={<>{t.org_path.join(' › ')} · login <span className="mono">{t.login}</span>{t.turret ? ` · turret ${t.turret}` : ''}{t.extension ? ` · ext ${t.extension}` : ''}</>}
        actions={<>
          <Button variant="default" component={Link} to={`/recordings?traderId=${t.id}`}>{t.recordings} recordings</Button>
          {t.can_manage && <Button variant="default" onClick={() => setModal('edit')}>Edit details</Button>}
          {t.can_manage && !t.left_at && <Button color="orange" variant="light" onClick={() => setModal('leaver')}>Record leaver</Button>}
          {t.can_manage && t.left_at && <Button variant="light" onClick={reinstate}>Reinstate</Button>}
        </>} />

      <Card withBorder mb="md">
        <Title order={5} mb={4}>Site, archive and retention</Title>
        <Text size="sm">Site: <b>{t.site ? t.site.name : 'none'}</b>{t.site_unit_id ? ' (given to them)' : t.site ? ' (from their org unit)' : ''}
          {t.site && <> · time zone <b>{t.site.timeZone}</b>{t.site.timeZoneFrom !== 'site' ? ' (console default — set it on the site)' : ''}</>}</Text>
        <Text size="sm">New calls are archived under <span className="mono">{t.archive_folder}</span> (the date is the site's local date)</Text>
        {t.effective_retention && <Text size="sm">Retention for new calls: <b>{years(t.effective_retention.days)}</b> ({t.effective_retention.days} days) — from {t.effective_retention.source}</Text>}
      </Card>

      {t.left_at && (
        <Alert color="gray" mb="md" title={`Left the organisation on ${dateTime(t.left_at)}`}>
          {t.left_reason && <Text size="sm">{t.left_reason}</Text>}
          <Text size="sm">Recorded by {t.retired_by_name || 'an administrator'}. Their {t.recordings} recordings remain searchable and are retained under the normal retention policy;
            their identities ended on the leaving date and are listed under “Include history”.</Text>
        </Alert>
      )}
      <Card withBorder>
        <Group justify="space-between" mb="sm" wrap="wrap">
          <div>
            <Title order={4}>Identities across integrations</Title>
            <Text size="sm" c="dimmed">How calls from every system are attributed to {t.display_name}. {current} current.</Text>
          </div>
          <Group gap="xs">
            <TextInput size="xs" placeholder="Filter" leftSection={<IconSearch size={14} />} value={q} onChange={(e) => setQ(e.currentTarget.value)} />
            <SegmentedControl size="xs" value={show ?? (t.left_at ? 'all' : 'current')} onChange={setShow} data={[{ value: 'current', label: 'Current' }, { value: 'all', label: 'Include history' }]} />
            {list.data?.canManage && list.data.integrations.length > 0 && !t.left_at && (
              <Button size="xs" leftSection={<IconPlus size={14} />} onClick={() => setModal('add')}>Add identity</Button>
            )}
          </Group>
        </Group>
        {list.isLoading ? <Loading /> : groups.length === 0 ? (
          <Stack align="center" py="lg" gap="xs">
            <Text c="dimmed">{(show ?? 'current') === 'current' && !t.left_at ? 'No current identities.' : 'No identities.'}</Text>
            {list.data?.canManage && list.data.integrations.length > 0 && <Button size="xs" onClick={() => setModal('add')}>Add the first one</Button>}
            {list.data?.canManage && list.data.integrations.length === 0 && <Text size="sm" c="dimmed">No integrations you can manage — <Anchor component={Link} to="/integrations">set one up</Anchor> first.</Text>}
          </Stack>
        ) : (
          <Table.ScrollContainer minWidth={760}>
            <Table>
              <Table.Thead><Table.Tr><Table.Th>Integration</Table.Th><Table.Th>Identity</Table.Th><Table.Th>Value</Table.Th><Table.Th>From</Table.Th><Table.Th>To</Table.Th><Table.Th /></Table.Tr></Table.Thead>
              <Table.Tbody>
                {groups.map(([name, rows]) => rows.map((m, i) => (
                  <Table.Tr key={m.id} c={m.valid_to ? 'dimmed' : undefined}>
                    <Table.Td>{i === 0 && (list.data?.canManage
                      ? <Anchor component={Link} to={`/integrations/${m.integration_id}`} size="sm" fw={500}>{name}</Anchor>
                      : <Text size="sm" fw={500}>{name}</Text>)}</Table.Td>
                    <Table.Td><Text size="sm">{kindLabel(types.data?.types, m.integration_type, m.kind)}</Text></Table.Td>
                    <Table.Td className="mono">{m.value}</Table.Td>
                    <Table.Td><Tooltip label={m.created_by_name ? `added by ${m.created_by_name}` : 'seeded'}><Text size="sm">{dateTime(m.valid_from)}</Text></Tooltip></Table.Td>
                    <Table.Td>{m.valid_to
                      ? <Tooltip label={m.ended_by_name ? `ended by ${m.ended_by_name}` : ''}><Text size="sm">{dateTime(m.valid_to)}</Text></Tooltip>
                      : <Badge size="sm" color="green" variant="light">current</Badge>}</Table.Td>
                    <Table.Td>
                      {!m.valid_to && m.can_manage && (
                        <Menu position="bottom-end">
                          <Menu.Target><ActionIcon variant="subtle" aria-label={`Actions for ${m.value}`}><IconDots size={16} /></ActionIcon></Menu.Target>
                          <Menu.Dropdown>
                            <Menu.Item onClick={() => setModal({ reassign: m })}>Reassign to someone else</Menu.Item>
                            <Menu.Item onClick={() => end(m)}>End</Menu.Item>
                            {!m.used && <Menu.Item color="red" onClick={() => del(m)}>Delete (correct a mistake)</Menu.Item>}
                          </Menu.Dropdown>
                        </Menu>
                      )}
                    </Table.Td>
                  </Table.Tr>
                )))}
              </Table.Tbody>
            </Table>
          </Table.ScrollContainer>
        )}
      </Card>
      {modal === 'leaver' && <LeaverModal trader={t} currentIdentities={current} onClose={() => setModal(null)} />}
      {modal === 'add' && list.data && <AddIdentityModal trader={t} list={list.data} onClose={() => setModal(null)} />}
      {modal === 'edit' && <TraderModal trader={t} orgUnitId={t.org_unit_id} onClose={() => { setModal(null); qc.invalidateQueries({ queryKey: ['trader', id] }); }} />}
      {modal && typeof modal === 'object' && <ReassignModal trader={t} mapping={modal.reassign} onClose={() => setModal(null)} />}
    </>
  );
}
