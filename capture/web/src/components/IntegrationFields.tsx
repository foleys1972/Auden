import { ActionIcon, Alert, Anchor, Autocomplete, Badge, Button, Card, Group, Modal, Select, SimpleGrid, Stack, Switch, Table, Text, TextInput, Tooltip } from '@mantine/core';
import { IconPencil, IconPlayerPlay, IconPlus, IconTrash } from '@tabler/icons-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import type { Integration } from '../types';
import { ErrorAlert, Loading, notifyError, notifyOk } from './common';
import { dateTime } from '../format';

interface FieldDef { id: number; key: string; label: string; source: string; path: string; extract: string | null; searchable: boolean; position: number }
interface FieldsResponse { fields: FieldDef[]; sources: string[]; suggestions: Record<string, string[]> }

const SOURCE_LABEL: Record<string, string> = {
  cdr: 'CUCM CDR column', sip_header: 'SIP header of the recording call', cisco_param: 'Cisco Built-in-Bridge parameter',
  siprec: 'SIPREC metadata field', wba: 'Turret (WBA) call field', import: 'Imported platform record field',
};
const SOURCE_HELP: Record<string, string> = {
  cdr: 'Filled when the call\'s CDR is matched (CDR import on this integration). Column names as in the CUCM CDR file.',
  sip_header: 'Taken when the call is archived. First value of the header.',
  cisco_param: 'Taken when the call is archived, from the near-end leg first, then the far-end leg.',
  siprec: 'Taken when the call is archived. Dotted path, e.g. caller.name.',
  wba: 'Filled when the turret call record is matched to the recording.',
  import: 'Taken when the item is imported. Dotted path into the platform\'s record, e.g. owner.email.',
};
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').replace(/^(\d)/, 'f_$1').slice(0, 40);

function FieldModal({ integ, data, field, onClose }: { integ: Integration; data: FieldsResponse; field: FieldDef | null; onClose: () => void }) {
  const qc = useQueryClient();
  const [f, setF] = useState({
    label: field?.label || '', key: field?.key || '', source: field?.source || data.sources[0], path: field?.path || '',
    extract: field?.extract || '', searchable: field ? field.searchable : true,
  });
  const [keyTouched, setKeyTouched] = useState(!!field);
  const [preview, setPreview] = useState<{ value: string | null; from: string | null; note: string | null } | null>(null);
  const save = useMutation({
    mutationFn: () => {
      const body = { ...f, extract: f.extract || null };
      return field ? api.patch(`/api/integrations/${integ.id}/fields/${field.id}`, body) : api.post(`/api/integrations/${integ.id}/fields`, body);
    },
    onSuccess: () => { notifyOk('Custom field saved'); qc.invalidateQueries({ queryKey: ['integration-fields', integ.id] }); onClose(); },
  });
  const tryIt = useMutation({
    mutationFn: () => api.post<{ value: string | null; from: string | null; note: string | null }>(`/api/integrations/${integ.id}/fields/preview`, { source: f.source, path: f.path, extract: f.extract || null }),
    onSuccess: setPreview, onError: notifyError,
  });
  return (
    <Modal opened onClose={onClose} title={field ? `Edit ${field.label}` : 'New custom field'} size="lg">
      <Stack>
        <TextInput label="Label" required placeholder="e.g. Hunt group" value={f.label}
          onChange={(e) => { const label = e.currentTarget.value; setF({ ...f, label, key: keyTouched ? f.key : slug(label) }); }} />
        <TextInput label="Key" required disabled={!!field} description="Stored with recordings and used in search. Cannot change once created." value={f.key}
          onChange={(e) => { setKeyTouched(true); setF({ ...f, key: e.currentTarget.value }); }} />
        <Select label="Source" allowDeselect={false} data={data.sources.map((s) => ({ value: s, label: SOURCE_LABEL[s] || s }))} value={f.source}
          onChange={(v) => { setF({ ...f, source: v!, path: '' }); setPreview(null); }} description={SOURCE_HELP[f.source]} />
        <Autocomplete label="Field" required placeholder={f.source === 'cdr' ? 'e.g. huntPilotDN' : f.source === 'sip_header' ? 'e.g. Cisco-Guid' : ''}
          data={data.suggestions[f.source] || []} value={f.path} onChange={(v) => { setF({ ...f, path: v }); setPreview(null); }} limit={50} />
        <TextInput label="Extract (optional)" placeholder="e.g. ^(\d{4}) for the first four digits" description="A regular expression. The first group in brackets is kept, or the whole match."
          value={f.extract} onChange={(e) => { setF({ ...f, extract: e.currentTarget.value }); setPreview(null); }} />
        <Switch label="Searchable (offered in Search → custom field)" checked={f.searchable} onChange={(e) => setF({ ...f, searchable: e.currentTarget.checked })} />
        <Group>
          <Button variant="default" leftSection={<IconPlayerPlay size={14} />} onClick={() => tryIt.mutate()} loading={tryIt.isPending} disabled={!f.path}>Try on latest data</Button>
          {preview && (preview.value !== null
            ? <Text size="sm">Value: <b>{preview.value}</b> <Text span size="xs" c="dimmed">from the {preview.from}</Text></Text>
            : <Text size="sm" c="dimmed">{preview.note}</Text>)}
        </Group>
        <Text size="xs" c="dimmed">New and changed fields apply to calls archived or matched from now on. Recordings already archived keep the values they had.</Text>
        {save.error && <Alert color="red">{(save.error as Error).message}</Alert>}
        <Group justify="flex-end"><Button variant="default" onClick={onClose}>Cancel</Button><Button onClick={() => save.mutate()} loading={save.isPending} disabled={!f.label || !f.key || !f.path}>Save</Button></Group>
      </Stack>
    </Modal>
  );
}

export function CustomFieldsTab({ integ }: { integ: Integration }) {
  const qc = useQueryClient();
  const [edit, setEdit] = useState<FieldDef | null | 'new'>(null);
  const { data, isLoading, error } = useQuery({ queryKey: ['integration-fields', integ.id], queryFn: () => api.get<FieldsResponse>(`/api/integrations/${integ.id}/fields`) });
  const del = useMutation({
    mutationFn: (fid: number) => api.del(`/api/integrations/${integ.id}/fields/${fid}`),
    onSuccess: () => { notifyOk('Custom field deleted'); qc.invalidateQueries({ queryKey: ['integration-fields', integ.id] }); }, onError: notifyError,
  });
  if (isLoading) return <Loading />;
  if (error || !data) return <ErrorAlert error={error} />;
  return (
    <Stack>
      <Group justify="space-between">
        <Text size="sm" c="dimmed" maw={760}>Extra values taken from this integration&apos;s call data and added to its recordings. They appear on each recording&apos;s Details tab and can be searched.</Text>
        <Button leftSection={<IconPlus size={16} />} onClick={() => setEdit('new')}>New custom field</Button>
      </Group>
      {data.fields.length === 0 ? <Alert variant="light">No custom fields yet.</Alert> : (
        <Table.ScrollContainer minWidth={700}>
          <Table>
            <Table.Thead><Table.Tr><Table.Th>Label</Table.Th><Table.Th>Key</Table.Th><Table.Th>From</Table.Th><Table.Th>Extract</Table.Th><Table.Th>Search</Table.Th><Table.Th /></Table.Tr></Table.Thead>
            <Table.Tbody>
              {data.fields.map((f) => (
                <Table.Tr key={f.id}>
                  <Table.Td><Text size="sm" fw={500}>{f.label}</Text></Table.Td>
                  <Table.Td><Text size="sm" className="mono">{f.key}</Text></Table.Td>
                  <Table.Td><Text size="sm">{SOURCE_LABEL[f.source] || f.source}</Text><Text size="xs" c="dimmed" className="mono">{f.path}</Text></Table.Td>
                  <Table.Td><Text size="xs" className="mono">{f.extract || '—'}</Text></Table.Td>
                  <Table.Td>{f.searchable ? <Badge size="xs" variant="light">searchable</Badge> : null}</Table.Td>
                  <Table.Td>
                    <Group gap={4} justify="flex-end">
                      <ActionIcon variant="subtle" onClick={() => setEdit(f)} aria-label={`Edit ${f.label}`}><IconPencil size={16} /></ActionIcon>
                      <Tooltip label="Delete the field. Values already on recordings stay."><ActionIcon variant="subtle" color="red" onClick={() => { if (window.confirm(`Delete the custom field ${f.label}?`)) del.mutate(f.id); }} aria-label={`Delete ${f.label}`}><IconTrash size={16} /></ActionIcon></Tooltip>
                    </Group>
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </Table.ScrollContainer>
      )}
      {edit && <FieldModal integ={integ} data={data} field={edit === 'new' ? null : edit} onClose={() => setEdit(null)} />}
    </Stack>
  );
}

interface CdrRow {
  id: number; pkid: string; global_call_id: string | null; orig_leg: string | null; dest_leg: string | null; originated_at: string | null; duration_s: number | null;
  calling_number: string | null; original_called: string | null; final_called: string | null; last_redirect: string | null; orig_device: string | null; dest_device: string | null;
  file_name: string | null; recordings: { id: number; uuid: string }[] | null;
}
interface CdrResponse {
  enabled: boolean; folder: string | null; totals: { total: number; matched: number }; records: CdrRow[];
  status: { state?: string; lastRunAt?: string; files?: number; records?: number; matched?: number; error?: string | null; lastFile?: string | null };
}

export function CdrTab({ integ }: { integ: Integration }) {
  const qc = useQueryClient();
  const { data, isLoading, error } = useQuery({ queryKey: ['integration-cdr', integ.id], queryFn: () => api.get<CdrResponse>(`/api/integrations/${integ.id}/cdr`), refetchInterval: 15000 });
  const run = useMutation({
    mutationFn: () => api.post<{ files: number; records: number; matched: number; error: string | null }>(`/api/integrations/${integ.id}/cdr/run`),
    onSuccess: (r) => { notifyOk(r.error ? `CDR import: ${r.error}` : `Read ${r.files} file(s), ${r.records} record(s), matched ${r.matched}`); qc.invalidateQueries({ queryKey: ['integration-cdr', integ.id] }); },
    onError: notifyError,
  });
  if (isLoading) return <Loading />;
  if (error || !data) return <ErrorAlert error={error} />;
  const st = data.status || {};
  return (
    <Stack>
      {!data.enabled && <Alert variant="light">CDR import is off. Turn on <b>Import CDR</b> and set the <b>CDR folder</b> in Settings.</Alert>}
      <SimpleGrid cols={{ base: 2, md: 4 }}>
        <Card withBorder padding="sm"><Text size="xs" c="dimmed">Folder</Text><Text size="sm" className="mono" style={{ wordBreak: 'break-all' }}>{data.folder || '—'}</Text></Card>
        <Card withBorder padding="sm"><Text size="xs" c="dimmed">Last read</Text><Text size="sm">{st.lastRunAt ? dateTime(st.lastRunAt) : 'never'}</Text>
          <Text size="xs" c={st.state === 'error' ? 'red' : 'dimmed'}>{st.state === 'error' ? st.error : st.lastFile ? `last file ${st.lastFile}` : ''}</Text></Card>
        <Card withBorder padding="sm"><Text size="xs" c="dimmed">CDR records</Text><Text size="xl" fw={700}>{data.totals.total}</Text></Card>
        <Card withBorder padding="sm"><Text size="xs" c="dimmed">Matched to recordings</Text><Text size="xl" fw={700}>{data.totals.matched}</Text></Card>
      </SimpleGrid>
      <Group><Button variant="default" onClick={() => run.mutate()} loading={run.isPending} disabled={!data.folder}>Read the folder now</Button>
        <Text size="xs" c="dimmed">The folder is read every 15 seconds while CDR import is on. Files are moved to processed/ (or failed/) once read.</Text></Group>
      {data.records.length > 0 && (
        <Table.ScrollContainer minWidth={900}>
          <Table>
            <Table.Thead><Table.Tr><Table.Th>Call started</Table.Th><Table.Th>Calling</Table.Th><Table.Th>Called</Table.Th><Table.Th>Devices</Table.Th><Table.Th>Legs</Table.Th><Table.Th>Length</Table.Th><Table.Th>Recording</Table.Th></Table.Tr></Table.Thead>
            <Table.Tbody>
              {data.records.map((c) => (
                <Table.Tr key={c.id}>
                  <Table.Td><Text size="sm">{dateTime(c.originated_at)}</Text></Table.Td>
                  <Table.Td><Text size="sm">{c.calling_number}</Text></Table.Td>
                  <Table.Td><Text size="sm">{c.final_called}{c.original_called && c.original_called !== c.final_called ? ` (dialled ${c.original_called})` : ''}</Text>
                    {c.last_redirect && <Text size="xs" c="dimmed">redirected by {c.last_redirect}</Text>}</Table.Td>
                  <Table.Td><Text size="xs" className="mono">{c.orig_device} → {c.dest_device}</Text></Table.Td>
                  <Table.Td><Text size="xs" className="mono">{c.orig_leg} / {c.dest_leg}</Text></Table.Td>
                  <Table.Td><Text size="sm">{c.duration_s ?? '—'} s</Text></Table.Td>
                  <Table.Td>{c.recordings && c.recordings.length
                    ? c.recordings.map((r) => <Anchor key={r.id} component={Link} to={`/recordings/${r.id}`} size="sm" mr={6}>open</Anchor>)
                    : <Text size="sm" c="dimmed">not recorded</Text>}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </Table.ScrollContainer>
      )}
    </Stack>
  );
}
