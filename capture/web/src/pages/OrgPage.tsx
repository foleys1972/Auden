import {
  ActionIcon, Anchor, Badge, Button, Card, Grid, Tooltip, Group, Menu, Modal, NumberInput, Select, Stack, Switch, Table, Tabs, Text, TextInput, Textarea, Title, UnstyledButton,
} from '@mantine/core';
import { modals } from '@mantine/modals';
import { IconChevronDown, IconChevronRight, IconDots, IconId, IconPencil, IconPlus, IconTrash } from '@tabler/icons-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, qs } from '../api';
import type { Line, OrgUnit, Trader } from '../types';
import { ErrorAlert, LineTypeBadge, Loading, OrgUnitSelect, PageHeader, notifyError, notifyOk, useOrgUnits } from '../components/common';
import { LINE_TYPE_LABEL, ORG_TYPE_LABEL, TIME_ZONES, years } from '../format';

const CHILD_TYPES: Record<string, string[]> = { firm: ['region', 'site', 'desk'], region: ['site', 'desk'], site: ['desk', 'team'], desk: ['team', 'desk'], team: ['team'] };

function TreeNode({ unit, byParent, selected, onSelect, depth, open, toggle }: {
  unit: OrgUnit; byParent: Map<number | null, OrgUnit[]>; selected: number | null; onSelect: (id: number) => void;
  depth: number; open: Set<number>; toggle: (id: number) => void;
}) {
  const kids = (byParent.get(unit.id) || []).sort((a, b) => a.name.localeCompare(b.name));
  const isOpen = open.has(unit.id);
  return (
    <>
      <Group gap={4} wrap="nowrap" pl={depth * 16} py={3} style={{ borderRadius: 4, background: selected === unit.id ? 'var(--mantine-color-indigo-light)' : undefined }}>
        <ActionIcon size="sm" variant="subtle" color="gray" onClick={() => toggle(unit.id)} style={{ visibility: kids.length ? 'visible' : 'hidden' }}
          aria-label={`${isOpen ? 'Collapse' : 'Expand'} ${unit.name}`} aria-expanded={isOpen} tabIndex={kids.length ? 0 : -1}>
          {isOpen ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
        </ActionIcon>
        <UnstyledButton onClick={() => onSelect(unit.id)} style={{ flex: 1 }} aria-current={selected === unit.id ? 'true' : undefined}>
          <Group gap={6} wrap="nowrap">
            <Text size="sm" fw={selected === unit.id ? 600 : 400} truncate>{unit.name}</Text>
            <Text size="xs" c="dimmed">{ORG_TYPE_LABEL[unit.type]}</Text>
          </Group>
        </UnstyledButton>
      </Group>
      {isOpen && kids.map((k) => <TreeNode key={k.id} unit={k} byParent={byParent} selected={selected} onSelect={onSelect} depth={depth + 1} open={open} toggle={toggle} />)}
    </>
  );
}

function UnitModal({ unit, parent, onClose }: { unit?: OrgUnit; parent?: OrgUnit; onClose: () => void }) {
  const qc = useQueryClient();
  const editing = !!unit;
  const [name, setName] = useState(unit?.name || '');
  const [type, setType] = useState<string | null>(unit?.type || (parent ? CHILD_TYPES[parent.type][0] : null));
  const [description, setDescription] = useState(unit?.description || '');
  const [retention, setRetention] = useState<number | string>(unit?.retention_days ?? '');
  const [parentId, setParentId] = useState<string | null>(unit?.parent_id ? String(unit.parent_id) : null);
  const [timeZone, setTimeZone] = useState<string | null>(unit?.time_zone || null);
  const [folder, setFolder] = useState(unit?.archive_folder || '');
  const m = useMutation({
    mutationFn: () => {
      const body = { name, type, description, retentionDays: retention === '' ? null : Number(retention), timeZone, archiveFolder: folder.trim() || null, ...(editing && unit!.parent_id ? { parentId: Number(parentId) } : {}) };
      return editing ? api.patch(`/api/org/units/${unit!.id}`, body) : api.post('/api/org/units', { ...body, parentId: parent!.id });
    },
    onSuccess: () => { notifyOk(editing ? 'Saved' : 'Created'); qc.invalidateQueries({ queryKey: ['org-units'] }); onClose(); },
    onError: notifyError,
  });
  const typeOptions = editing ? (unit!.type === 'firm' ? ['firm'] : ['region', 'site', 'desk', 'team']) : CHILD_TYPES[parent!.type];
  return (
    <Modal opened onClose={onClose} title={editing ? `Edit ${unit!.name}` : `Add under ${parent!.name}`}>
      <Stack>
        <TextInput label="Name" required value={name} onChange={(e) => setName(e.currentTarget.value)} />
        <Select label="Type" data={typeOptions.map((t) => ({ value: t, label: ORG_TYPE_LABEL[t] }))} value={type} onChange={setType} allowDeselect={false} />
        {editing && unit!.parent_id && <OrgUnitSelect label="Parent" value={parentId} onChange={setParentId} allowDeselect={false} />}
        <NumberInput label="Retention override (days)" description="Leave empty to inherit from the parent. Applies to new recordings only." min={1} value={retention} onChange={setRetention} />
        {type === 'site' && (
          <>
            <Select label="Time zone" searchable clearable data={TIME_ZONES} value={timeZone} onChange={setTimeZone} placeholder="Console default"
              description="Local time of people at this site: shown with each call, and the date of their archive folders" />
            <TextInput label="Archive folder" value={folder} onChange={(e) => setFolder(e.currentTarget.value)} placeholder={name.toLowerCase().replace(/[^a-z0-9._-]+/g, '-')}
              description="New calls are archived under <folder>/<person login>/<year>/<month>/<day>/. Letters, digits, dot, dash, underscore." />
          </>
        )}
        <Textarea label="Description" autosize value={description} onChange={(e) => setDescription(e.currentTarget.value)} />
        <Group justify="flex-end"><Button variant="default" onClick={onClose}>Cancel</Button><Button onClick={() => m.mutate()} loading={m.isPending} disabled={!name.trim()}>Save</Button></Group>
      </Stack>
    </Modal>
  );
}

export function TraderModal({ trader, orgUnitId, onClose }: { trader?: Trader; orgUnitId: number; onClose: () => void }) {
  const qc = useQueryClient();
  const [f, setF] = useState({ login: trader?.login || '', displayName: trader?.display_name || '', turret: trader?.turret || '', extension: trader?.extension || '', orgUnitId: String(trader?.org_unit_id || orgUnitId),
    siteUnitId: trader?.site_unit_id ? String(trader.site_unit_id) : null as string | null, retentionDays: trader?.retention_days ?? ('' as number | string) });
  const units = useQuery({ queryKey: ['org-units'], queryFn: () => api.get<{ units: OrgUnit[] }>('/api/org/units') });
  const sites = (units.data?.units || []).filter((u) => u.type === 'site');
  const body = () => ({ ...f, siteUnitId: f.siteUnitId ? Number(f.siteUnitId) : null, retentionDays: f.retentionDays === '' ? null : Number(f.retentionDays) });
  const m = useMutation({
    mutationFn: () => (trader ? api.patch(`/api/org/traders/${trader.id}`, body()) : api.post('/api/org/traders', body())),
    onSuccess: () => { notifyOk('Saved'); qc.invalidateQueries({ queryKey: ['traders'] }); qc.invalidateQueries({ queryKey: ['org-units'] }); onClose(); },
    onError: notifyError,
  });
  return (
    <Modal opened onClose={onClose} title={trader ? `Edit ${trader.display_name}` : 'Add trader'}>
      <Stack>
        <TextInput label="Name" required value={f.displayName} onChange={(e) => setF({ ...f, displayName: e.currentTarget.value })} />
        <TextInput label="WBA login" description="Used to match calls to this trader" required value={f.login} onChange={(e) => setF({ ...f, login: e.currentTarget.value })} />
        <Group grow>
          <TextInput label="Turret" value={f.turret} onChange={(e) => setF({ ...f, turret: e.currentTarget.value })} />
          <TextInput label="Extension" value={f.extension} onChange={(e) => setF({ ...f, extension: e.currentTarget.value })} />
        </Group>
        <OrgUnitSelect label="Org unit" value={f.orgUnitId} onChange={(v) => setF({ ...f, orgUnitId: v! })} allowDeselect={false} />
        <Select label="Site" clearable placeholder="The site above their org unit" value={f.siteUnitId} onChange={(v) => setF({ ...f, siteUnitId: v })}
          data={sites.map((s) => ({ value: String(s.id), label: `${s.name}${s.time_zone ? ` (${s.time_zone})` : ''}` }))}
          description="Only if they sit at a different site from their desk: decides their local time and archive folder" />
        <NumberInput label="Retention override (days)" description="Empty = their line, org unit or site decides. A line's own retention still comes first." min={1} value={f.retentionDays} onChange={(v) => setF({ ...f, retentionDays: v })} />
        {trader && <Text size="xs" c="dimmed">To record that this person has left, use “Record leaver” on their page.</Text>}
        <Group justify="flex-end"><Button variant="default" onClick={onClose}>Cancel</Button><Button onClick={() => m.mutate()} loading={m.isPending}>Save</Button></Group>
      </Stack>
    </Modal>
  );
}

function LineModal({ line, orgUnitId, onClose }: { line?: Line; orgUnitId: number; onClose: () => void }) {
  const qc = useQueryClient();
  const [f, setF] = useState({
    name: line?.name || '', type: line?.type || 'ard', localExtension: line?.local_extension || '', remoteExtension: line?.remote_extension || '',
    turret: line?.turret || '', counterparty: line?.counterparty || '', description: line?.description || '',
    retentionDays: line?.retention_days ?? ('' as number | string), enabled: line?.enabled ?? true, orgUnitId: String(line?.org_unit_id || orgUnitId),
  });
  const m = useMutation({
    mutationFn: () => {
      const body = { ...f, retentionDays: f.retentionDays === '' ? null : Number(f.retentionDays) };
      return line ? api.patch(`/api/org/lines/${line.id}`, body) : api.post('/api/org/lines', body);
    },
    onSuccess: () => { notifyOk('Saved'); qc.invalidateQueries({ queryKey: ['lines'] }); qc.invalidateQueries({ queryKey: ['org-units'] }); onClose(); },
    onError: notifyError,
  });
  return (
    <Modal opened onClose={onClose} title={line ? `Edit ${line.name}` : 'Add line'} size="lg">
      <Stack>
        <Group grow>
          <TextInput label="Line name" required value={f.name} onChange={(e) => setF({ ...f, name: e.currentTarget.value })} />
          <Select label="Wire type" allowDeselect={false} value={f.type} onChange={(v) => setF({ ...f, type: v as Line['type'] })}
            data={Object.entries(LINE_TYPE_LABEL).map(([value, label]) => ({ value, label }))} />
        </Group>
        <Group grow>
          <TextInput label="Local extension" value={f.localExtension} onChange={(e) => setF({ ...f, localExtension: e.currentTarget.value })} />
          <TextInput label="Remote extension" value={f.remoteExtension} onChange={(e) => setF({ ...f, remoteExtension: e.currentTarget.value })} />
          <TextInput label="Turret" value={f.turret} onChange={(e) => setF({ ...f, turret: e.currentTarget.value })} />
        </Group>
        <TextInput label="Counterparty" value={f.counterparty} onChange={(e) => setF({ ...f, counterparty: e.currentTarget.value })} />
        <Group grow>
          <OrgUnitSelect label="Org unit" value={f.orgUnitId} onChange={(v) => setF({ ...f, orgUnitId: v! })} allowDeselect={false} />
          <NumberInput label="Retention override (days)" description="Empty = inherit" min={1} value={f.retentionDays} onChange={(v) => setF({ ...f, retentionDays: v })} />
        </Group>
        <Textarea label="Description" autosize value={f.description} onChange={(e) => setF({ ...f, description: e.currentTarget.value })} />
        <Switch label="Recording enabled" checked={f.enabled} onChange={(e) => setF({ ...f, enabled: e.currentTarget.checked })} />
        <Group justify="flex-end"><Button variant="default" onClick={onClose}>Cancel</Button><Button onClick={() => m.mutate()} loading={m.isPending}>Save</Button></Group>
      </Stack>
    </Modal>
  );
}

export function OrgPage() {
  const qc = useQueryClient();
  const { data, isLoading, error } = useOrgUnits();
  const [selected, setSelected] = useState<number | null>(null);
  const [open, setOpen] = useState<Set<number>>(new Set());
  const [modal, setModal] = useState<null | { kind: 'unit-new' | 'unit-edit' | 'trader' | 'line'; item?: any }>(null);
  const [showLeavers, setShowLeavers] = useState(false);

  const byParent = useMemo(() => {
    const m = new Map<number | null, OrgUnit[]>();
    for (const u of data?.units || []) { if (!m.has(u.parent_id)) m.set(u.parent_id, []); m.get(u.parent_id)!.push(u); }
    return m;
  }, [data]);
  useEffect(() => {
    if (data && selected === null && data.roots.length) { setSelected(data.roots[0]); setOpen(new Set(data.units.filter((u) => u.type !== 'desk' && u.type !== 'team').map((u) => u.id))); }
  }, [data, selected]);

  const unit = data?.units.find((u) => u.id === selected);
  const manage = !!unit?.can_manage; // rights are per org unit
  const traders = useQuery({ queryKey: ['traders', selected], queryFn: () => api.get<{ traders: Trader[] }>(`/api/org/traders${qs({ orgUnitId: selected })}`), enabled: !!selected });
  const lines = useQuery({ queryKey: ['lines', selected], queryFn: () => api.get<{ lines: Line[] }>(`/api/org/lines${qs({ orgUnitId: selected })}`), enabled: !!selected });

  const del = (url: string, what: string, invalidate: string) => modals.openConfirmModal({
    title: `Delete ${what}?`, labels: { confirm: 'Delete', cancel: 'Cancel' }, confirmProps: { color: 'red' },
    children: <Text size="sm">This cannot be undone. Items with recordings cannot be deleted — disable them instead.</Text>,
    onConfirm: () => api.del(url).then(() => { notifyOk('Deleted'); qc.invalidateQueries({ queryKey: [invalidate] }); qc.invalidateQueries({ queryKey: ['org-units'] }); }).catch(notifyError),
  });

  if (isLoading) return <Loading />;
  if (error || !data) return <ErrorAlert error={error} />;
  const toggle = (id: number) => setOpen((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  return (
    <>
      <PageHeader title="Organisation" description="Firm structure, traders and lines. Retention and access inherit down the tree." />
      <Grid>
        <Grid.Col span={{ base: 12, md: 4, lg: 3 }}>
          <Card withBorder>
            {data.roots.length === 0 && <Text size="sm" c="dimmed">You have no access to any org unit.</Text>}
            {data.roots.map((rid) => {
              const root = data.units.find((u) => u.id === rid)!;
              return <TreeNode key={rid} unit={root} byParent={byParent} selected={selected} onSelect={setSelected} depth={0} open={open} toggle={toggle} />;
            })}
          </Card>
        </Grid.Col>
        <Grid.Col span={{ base: 12, md: 8, lg: 9 }}>
          {unit && (
            <Card withBorder>
              <Group justify="space-between" align="flex-start" mb="sm">
                <div>
                  <Group gap="xs"><Title order={3}>{unit.name}</Title><Badge variant="light">{ORG_TYPE_LABEL[unit.type]}</Badge></Group>
                  {unit.description && <Text size="sm" c="dimmed">{unit.description}</Text>}
                  <Text size="sm" mt={4}>Retention: <b>{years(unit.effective_retention_days)}</b> ({unit.effective_retention_days} days) — from {unit.retention_source}</Text>
                  {unit.type === 'site' && <Text size="sm">Time zone: <b>{unit.time_zone || 'console default'}</b> · archive folder <span className="mono">{unit.archive_folder || '—'}/</span></Text>}
                  <Text size="xs" c="dimmed">{unit.traders} traders · {unit.lines} lines · {unit.users} users · {unit.recordings} recordings directly in this unit</Text>
                </div>
                {manage && (
                  <Group gap="xs">
                    <Button size="xs" leftSection={<IconPlus size={14} />} onClick={() => setModal({ kind: 'unit-new' })}>Add sub-unit</Button>
                    <Menu position="bottom-end">
                      <Menu.Target><ActionIcon variant="default" aria-label="More"><IconDots size={16} /></ActionIcon></Menu.Target>
                      <Menu.Dropdown>
                        <Menu.Item leftSection={<IconPencil size={14} />} onClick={() => setModal({ kind: 'unit-edit' })}>Edit / move</Menu.Item>
                        {unit.parent_id && <Menu.Item color="red" leftSection={<IconTrash size={14} />} onClick={() => del(`/api/org/units/${unit.id}`, unit.name, 'org-units')}>Delete</Menu.Item>}
                      </Menu.Dropdown>
                    </Menu>
                  </Group>
                )}
              </Group>
              <Tabs defaultValue="traders">
                <Tabs.List mb="sm">
                  <Tabs.Tab value="traders">Traders ({traders.data ? traders.data.traders.filter((t) => !t.left_at).length : '…'})</Tabs.Tab>
                  <Tabs.Tab value="lines">Lines ({lines.data?.lines.length ?? '…'})</Tabs.Tab>
                </Tabs.List>
                <Tabs.Panel value="traders">
                  <Group justify="space-between" mb="xs">
                    <Switch size="sm" label={`Show leavers (${traders.data?.traders.filter((t) => t.left_at).length ?? 0})`} checked={showLeavers} onChange={(e) => setShowLeavers(e.currentTarget.checked)} />
                    {manage && <Button size="xs" variant="light" leftSection={<IconPlus size={14} />} onClick={() => setModal({ kind: 'trader' })}>Add trader</Button>}
                  </Group>
                  <Table.ScrollContainer minWidth={600}>
                    <Table>
                      <Table.Thead><Table.Tr><Table.Th>Name</Table.Th><Table.Th>Login</Table.Th><Table.Th>Turret</Table.Th><Table.Th>Org unit</Table.Th><Table.Th>Recordings</Table.Th><Table.Th /></Table.Tr></Table.Thead>
                      <Table.Tbody>
                        {(traders.data?.traders || []).filter((t) => showLeavers || !t.left_at).map((t) => (
                          <Table.Tr key={t.id} c={t.left_at ? 'dimmed' : undefined}>
                            <Table.Td><Anchor component={Link} to={`/organisation/traders/${t.id}`} size="sm" className="row-link">{t.display_name}</Anchor>{t.left_at && <Badge size="xs" color="gray" ml={6}>left {t.left_at.slice(0, 10)}</Badge>}</Table.Td>
                            <Table.Td className="mono">{t.login}</Table.Td><Table.Td>{t.turret}</Table.Td><Table.Td>{t.org_unit_name}</Table.Td><Table.Td>{t.recordings}</Table.Td>
                            <Table.Td>{manage && (
                              <Group gap={4} justify="flex-end" wrap="nowrap">
                                <Tooltip label="Identities"><ActionIcon variant="subtle" component={Link} to={`/organisation/traders/${t.id}`} aria-label={`Identities of ${t.display_name}`}><IconId size={14} /></ActionIcon></Tooltip>
                                <ActionIcon variant="subtle" onClick={() => setModal({ kind: 'trader', item: t })} aria-label="Edit"><IconPencil size={14} /></ActionIcon>
                                <ActionIcon variant="subtle" color="red" onClick={() => del(`/api/org/traders/${t.id}`, t.display_name, 'traders')} aria-label="Delete"><IconTrash size={14} /></ActionIcon>
                              </Group>)}
                            </Table.Td>
                          </Table.Tr>
                        ))}
                      </Table.Tbody>
                    </Table>
                  </Table.ScrollContainer>
                </Tabs.Panel>
                <Tabs.Panel value="lines">
                  {manage && <Group justify="flex-end" mb="xs"><Button size="xs" variant="light" leftSection={<IconPlus size={14} />} onClick={() => setModal({ kind: 'line' })}>Add line</Button></Group>}
                  <Table.ScrollContainer minWidth={700}>
                    <Table>
                      <Table.Thead><Table.Tr><Table.Th>Line</Table.Th><Table.Th>Type</Table.Th><Table.Th>Local ↔ remote</Table.Th><Table.Th>Counterparty</Table.Th><Table.Th>Retention</Table.Th><Table.Th>Recordings</Table.Th><Table.Th /></Table.Tr></Table.Thead>
                      <Table.Tbody>
                        {(lines.data?.lines || []).map((l) => (
                          <Table.Tr key={l.id} c={l.enabled ? undefined : 'dimmed'}>
                            <Table.Td>{l.name}{!l.enabled && <Badge size="xs" color="gray" ml={6}>disabled</Badge>}</Table.Td>
                            <Table.Td><LineTypeBadge type={l.type} /></Table.Td>
                            <Table.Td className="mono">{l.local_extension || '—'} ↔ {l.remote_extension || '—'}</Table.Td>
                            <Table.Td>{l.counterparty}</Table.Td>
                            <Table.Td>{l.retention_days ? `${years(l.retention_days)} (override)` : 'inherited'}</Table.Td>
                            <Table.Td>{l.recordings}</Table.Td>
                            <Table.Td>{manage && (
                              <Group gap={4} justify="flex-end" wrap="nowrap">
                                <ActionIcon variant="subtle" onClick={() => setModal({ kind: 'line', item: l })} aria-label="Edit"><IconPencil size={14} /></ActionIcon>
                                <ActionIcon variant="subtle" color="red" onClick={() => del(`/api/org/lines/${l.id}`, l.name, 'lines')} aria-label="Delete"><IconTrash size={14} /></ActionIcon>
                              </Group>)}
                            </Table.Td>
                          </Table.Tr>
                        ))}
                      </Table.Tbody>
                    </Table>
                  </Table.ScrollContainer>
                </Tabs.Panel>
              </Tabs>
            </Card>
          )}
        </Grid.Col>
      </Grid>
      {modal?.kind === 'unit-new' && unit && <UnitModal parent={unit} onClose={() => setModal(null)} />}
      {modal?.kind === 'unit-edit' && unit && <UnitModal unit={unit} onClose={() => setModal(null)} />}
      {modal?.kind === 'trader' && unit && <TraderModal trader={modal.item} orgUnitId={unit.id} onClose={() => setModal(null)} />}
      {modal?.kind === 'line' && unit && <LineModal line={modal.item} orgUnitId={unit.id} onClose={() => setModal(null)} />}
    </>
  );
}
