import { Alert, Anchor, Badge, Button, Card, Group, Modal, MultiSelect, SegmentedControl, Stack, Table, Text, TextInput, Textarea } from '@mantine/core';
import { DatePickerInput } from '@mantine/dates';
import { IconPlus } from '@tabler/icons-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import dayjs from 'dayjs';
import { api } from '../api';
import { useAuth } from '../auth';
import type { Hold, HoldScope, Line, Trader } from '../types';
import { ErrorAlert, Loading, PageHeader, notifyOk, options, orgOptions, traderOptions, useOrgUnits } from '../components/common';
import { date, dateTime } from '../format';

export const SCOPE_LABEL: Record<string, string> = { recordings: 'Selected recordings', trader: 'Trader', line: 'Line', org_unit: 'Org unit' };

export function describeScope(s: HoldScope) {
  const range = s.from || s.to ? ` · ${s.from ? date(s.from) : 'any time'} → ${s.to ? date(s.to) : 'ongoing'}` : ' · all time, including future calls';
  return `${SCOPE_LABEL[s.type]} (${s.ids.length})${s.type === 'recordings' ? '' : range}`;
}

function NewHoldModal({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const nav = useNavigate();
  const [type, setType] = useState<HoldScope['type']>('trader');
  const [ids, setIds] = useState<string[]>([]);
  const [range, setRange] = useState<[Date | null, Date | null]>([null, null]);
  const [name, setName] = useState('');
  const [caseRef, setCaseRef] = useState('');
  const [reason, setReason] = useState('');
  const traders = useQuery({ queryKey: ['traders'], queryFn: () => api.get<{ traders: Trader[] }>('/api/org/traders') });
  const lines = useQuery({ queryKey: ['lines'], queryFn: () => api.get<{ lines: Line[] }>('/api/org/lines') });
  const units = useOrgUnits();
  const scope = { type, ids: ids.map(Number), from: range[0] ? dayjs(range[0]).startOf('day').toISOString() : null, to: range[1] ? dayjs(range[1]).endOf('day').toISOString() : null };
  const preview = useQuery({
    queryKey: ['hold-preview', scope],
    queryFn: () => api.post<{ n: number; first: string | null; last: string | null }>('/api/holds/preview', { scope }),
    enabled: ids.length > 0,
  });
  const create = useMutation({
    mutationFn: () => api.post<{ id: number; recordings: number }>('/api/holds', { name, caseRef, reason, scope }),
    onSuccess: (r) => { notifyOk(`Hold created covering ${r.recordings} recordings`); qc.invalidateQueries(); onClose(); nav(`/holds/${r.id}`); },
  });
  const choices = type === 'trader' ? traderOptions(traders.data?.traders)
    : type === 'line' ? options(lines.data?.lines, (l) => l.id, (l) => l.name)
      : units.data ? orgOptions(units.data.units, units.data.roots).map((o) => ({ ...o, label: o.label.trim() })) : [];

  return (
    <Modal opened onClose={onClose} title="New legal hold" size="lg">
      <Stack>
        <TextInput label="Name" required value={name} onChange={(e) => setName(e.currentTarget.value)} placeholder="e.g. FX fixing enquiry" />
        <Group grow>
          <TextInput label="Case / matter reference" value={caseRef} onChange={(e) => setCaseRef(e.currentTarget.value)} />
        </Group>
        <Textarea label="Reason" required autosize minRows={2} value={reason} onChange={(e) => setReason(e.currentTarget.value)} />
        <SegmentedControl value={type} onChange={(v) => { setType(v as HoldScope['type']); setIds([]); }}
          data={[{ value: 'trader', label: 'Traders' }, { value: 'line', label: 'Lines' }, { value: 'org_unit', label: 'Org units' }]} />
        <MultiSelect label={`Which ${SCOPE_LABEL[type].toLowerCase()}s`} searchable data={choices} value={ids} onChange={setIds} required />
        <DatePickerInput type="range" label="Calls between (optional)" description="Leave the end open to keep capturing new calls automatically" clearable value={range} onChange={setRange} />
        {ids.length > 0 && preview.data && (
          <Alert color="orange">
            Currently matches <b>{preview.data.n}</b> recordings{preview.data.n ? ` (${date(preview.data.first)} – ${date(preview.data.last)})` : ''}.
            {!range[1] && ' New matching calls will be added automatically.'}
          </Alert>
        )}
        {create.error && <Alert color="red">{(create.error as Error).message}</Alert>}
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>Cancel</Button>
          <Button color="orange" onClick={() => create.mutate()} loading={create.isPending} disabled={!name.trim() || !reason.trim() || !ids.length}>Create hold</Button>
        </Group>
      </Stack>
    </Modal>
  );
}

export function HoldsPage() {
  const { can } = useAuth();
  const nav = useNavigate();
  const [status, setStatus] = useState('active');
  const [creating, setCreating] = useState(false);
  const { data, isLoading, error } = useQuery({
    queryKey: ['holds', status],
    queryFn: () => api.get<{ holds: Hold[] }>(`/api/holds${status === 'all' ? '' : `?status=${status}`}`),
  });
  return (
    <>
      <PageHeader title="Legal holds" description="Recordings on hold are kept past their retention date until every hold covering them is released."
        actions={can('holds.manage') && <Button color="orange" leftSection={<IconPlus size={16} />} onClick={() => setCreating(true)}>New hold</Button>} />
      <SegmentedControl mb="sm" value={status} onChange={setStatus} data={[{ value: 'active', label: 'Active' }, { value: 'released', label: 'Released' }, { value: 'all', label: 'All' }]} />
      <ErrorAlert error={error} />
      {isLoading ? <Loading /> : (
        <Card withBorder p={0}>
          <Table.ScrollContainer minWidth={800}>
            <Table>
              <Table.Thead><Table.Tr><Table.Th>Name</Table.Th><Table.Th>Case ref</Table.Th><Table.Th>Scope</Table.Th><Table.Th>Recordings</Table.Th><Table.Th>Created</Table.Th><Table.Th>Status</Table.Th></Table.Tr></Table.Thead>
              <Table.Tbody>
                {data?.holds.length === 0 && <Table.Tr><Table.Td colSpan={6}><Text c="dimmed" ta="center" py="lg">No holds</Text></Table.Td></Table.Tr>}
                {data?.holds.map((h) => (
                  <Table.Tr key={h.id} className="clickable-row" onClick={() => nav(`/holds/${h.id}`)}>
                    <Table.Td fw={500}><Anchor component={Link} to={`/holds/${h.id}`} className="row-link" onClick={(e) => e.stopPropagation()}>{h.name}</Anchor></Table.Td>
                    <Table.Td className="mono">{h.case_ref}</Table.Td>
                    <Table.Td><Text size="sm">{describeScope(h.scope)}</Text></Table.Td>
                    <Table.Td>{h.items}</Table.Td>
                    <Table.Td><Text size="sm">{dateTime(h.created_at)}</Text><Text size="xs" c="dimmed">{h.created_by_name}</Text></Table.Td>
                    <Table.Td><Badge color={h.status === 'active' ? 'orange' : 'gray'}>{h.status}</Badge></Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          </Table.ScrollContainer>
        </Card>
      )}
      {creating && <NewHoldModal onClose={() => setCreating(false)} />}
    </>
  );
}
