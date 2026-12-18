import { Alert, Anchor, Badge, Button, Card, Group, NumberInput, SegmentedControl, SimpleGrid, Stack, Table, Text, TextInput, Title } from '@mantine/core';
import { modals } from '@mantine/modals';
import { IconShieldCheck, IconTrash } from '@tabler/icons-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../api';
import { useAuth } from '../auth';
import { ErrorAlert, Loading, PageHeader, notifyError, notifyOk } from '../components/common';
import { bytes, date, dateTime, years, LINE_TYPE_LABEL, ORG_TYPE_LABEL } from '../format';

interface Summary {
  archived: number; purged: number; bytes: number; oldest: string | null; past_retention: number; due_30d: number; due_90d: number;
  verified_ok: number; verified_failed: number; unverified: number; heldPastRetention: number;
  store: { root: string; bytes: number; files: number };
  retention: { defaultDays: number; minimumDays: number; autoPurge: boolean };
  overrides: { kind: 'org_unit' | 'line' | 'trader'; id: number; name: string; detail: string; retention_days: number }[];
}
interface Due { id: number; uuid: string; start_time: string; retention_until: string; archive_bytes: number; org_unit_name: string; line_name: string | null }

/** Irreversible: the user must type the number of recordings to enable the button. */
function PurgeConfirm({ count, onConfirm, onCancel }: { count: number; onConfirm: () => void; onCancel: () => void }) {
  const [typed, setTyped] = useState('');
  return (
    <Stack>
      <Alert color="red" variant="light">
        This permanently deletes the audio of <b>{count}</b> recordings that are past their retention date and not on legal hold.
        Their metadata is kept and every deletion is audited. It cannot be undone.
      </Alert>
      <TextInput label={`Type ${count} to confirm`} value={typed} onChange={(e) => setTyped(e.currentTarget.value)} data-autofocus />
      <Group justify="flex-end">
        <Button variant="default" onClick={onCancel}>Cancel</Button>
        <Button color="red" disabled={typed.trim() !== String(count)} onClick={onConfirm}>Purge {count} recordings</Button>
      </Group>
    </Stack>
  );
}

const Stat = ({ label, value, sub, color }: { label: string; value: React.ReactNode; sub?: string; color?: string }) => (
  <Card withBorder><Text size="xs" c="dimmed" tt="uppercase" fw={600}>{label}</Text><Text fz={24} fw={600} c={color}>{value}</Text>{sub && <Text size="xs" c="dimmed">{sub}</Text>}</Card>
);

export function ArchivePage() {
  const { can } = useAuth();
  const nav = useNavigate();
  const qc = useQueryClient();
  const [dueWindow, setDueWindow] = useState('0');
  const [verifyN, setVerifyN] = useState<number | string>(200);
  const summary = useQuery({ queryKey: ['archive-summary'], queryFn: () => api.get<Summary>('/api/archive/summary') });
  const due = useQuery({ queryKey: ['archive-due', dueWindow], queryFn: () => api.get<{ recordings: Due[] }>(`/api/archive/due?days=${dueWindow}`) });

  const purge = useMutation({
    mutationFn: () => api.post<{ purged: number; bytes: number; failed: { uuid: string; error: string }[] }>('/api/archive/purge'),
    onSuccess: (r) => {
      notifyOk(`Purged ${r.purged} recordings (${bytes(r.bytes)})${r.failed.length ? ` — ${r.failed.length} failed` : ''}`);
      qc.invalidateQueries();
    },
    onError: notifyError,
  });
  const verify = useMutation({
    mutationFn: () => api.post<{ checked: number; failed: string[] }>('/api/archive/verify', { limit: Number(verifyN) }),
    onSuccess: (r) => {
      if (r.failed.length) notifyError(`${r.failed.length} of ${r.checked} recordings FAILED integrity checks`);
      else notifyOk(`${r.checked} recordings verified — all hashes match`);
      qc.invalidateQueries({ queryKey: ['archive-summary'] });
    },
    onError: notifyError,
  });

  if (summary.isLoading) return <Loading />;
  if (summary.error || !summary.data) return <ErrorAlert error={summary.error} />;
  const s = summary.data;
  const confirmPurge = () => modals.open({
    title: 'Purge expired recordings?',
    children: <PurgeConfirm count={s.past_retention} onConfirm={() => { modals.closeAll(); purge.mutate(); }} onCancel={() => modals.closeAll()} />,
  });

  return (
    <>
      <PageHeader title="Archive & retention" description={`Archive folder: ${s.store.root}`} />
      <SimpleGrid cols={{ base: 2, md: 4 }}>
        <Stat label="Archived recordings" value={s.archived.toLocaleString()} sub={`${bytes(s.bytes)} · oldest ${date(s.oldest)}`} />
        <Stat label="Past retention" value={s.past_retention} color={s.past_retention ? 'orange' : undefined} sub={`${s.heldPastRetention} more kept by legal hold`} />
        <Stat label="Reach retention" value={s.due_30d} sub={`in 30 days · ${s.due_90d} in 90 days`} />
        <Stat label="Integrity" value={s.verified_failed ? `${s.verified_failed} failed` : 'OK'} color={s.verified_failed ? 'red' : 'green'} sub={`${s.verified_ok} verified · ${s.unverified} not yet checked`} />
      </SimpleGrid>

      <SimpleGrid cols={{ base: 1, lg: 2 }} mt="md">
        <Card withBorder>
          <Title order={5} mb="xs">Retention policy</Title>
          <Text size="sm">Default <b>{years(s.retention.defaultDays)}</b> ({s.retention.defaultDays} days) · minimum {s.retention.minimumDays} days · automatic purge <Badge size="sm" color={s.retention.autoPurge ? 'green' : 'gray'}>{s.retention.autoPurge ? 'on' : 'off'}</Badge></Text>
          <Text size="xs" c="dimmed" mb="sm">Order: a line's own retention, then the person's, then their org unit (team, desk, site …), then this default. Fixed for each recording when it is archived; changes apply to new recordings only.</Text>
          <Title order={6} mb={4}>Overrides</Title>
          {s.overrides.length === 0 ? <Text size="sm" c="dimmed">None — everything uses the default.</Text> : (
            <Table>
              <Table.Tbody>
                {s.overrides.map((o) => (
                  <Table.Tr key={`${o.kind}-${o.id}`}>
                    <Table.Td>{o.name}</Table.Td>
                    <Table.Td><Text size="xs" c="dimmed">{o.kind === 'line' ? `${LINE_TYPE_LABEL[o.detail]} line` : o.kind === 'trader' ? `person (${o.detail})` : ORG_TYPE_LABEL[o.detail]}</Text></Table.Td>
                    <Table.Td>{years(o.retention_days)}</Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          )}
          <Text size="xs" mt="sm"><Link to="/organisation">Change overrides in Organisation</Link>{can('settings.view') && <> · <Link to="/settings">default in Settings</Link></>}</Text>
        </Card>
        <Card withBorder>
          <Title order={5} mb="xs">Actions</Title>
          <Stack>
            <div>
              <Text size="sm" mb={6}>Re-hash archived files and compare with the hashes recorded at archive time (least recently checked first).</Text>
              <Group>
                <NumberInput w={120} min={1} max={5000} value={verifyN} onChange={setVerifyN} disabled={!can('archive.manage')} />
                <Button leftSection={<IconShieldCheck size={16} />} onClick={() => verify.mutate()} loading={verify.isPending} disabled={!can('archive.manage')}>Verify recordings</Button>
              </Group>
            </div>
            <div>
              <Text size="sm" mb={6}>Delete the audio of recordings past retention that are not on hold.{!s.retention.autoPurge && ' Automatic purge is off, so this only happens when run here.'}</Text>
              <Button color="red" variant="light" leftSection={<IconTrash size={16} />} onClick={confirmPurge} loading={purge.isPending}
                disabled={!can('archive.manage') || s.past_retention === 0}>Purge {s.past_retention} expired recordings</Button>
            </div>
            {!can('archive.manage') && <Alert color="gray">Only administrators can verify or purge.</Alert>}
          </Stack>
        </Card>
      </SimpleGrid>

      <Card withBorder mt="md">
        <Group justify="space-between" mb="sm">
          <Title order={5}>Retention due</Title>
          <SegmentedControl size="xs" value={dueWindow} onChange={setDueWindow} data={[{ value: '0', label: 'Past retention' }, { value: '30', label: 'Within 30 days' }, { value: '90', label: 'Within 90 days' }]} />
        </Group>
        <Text size="xs" c="dimmed" mb="xs">Recordings on legal hold are excluded.</Text>
        <Table.ScrollContainer minWidth={600}>
          <Table>
            <Table.Thead><Table.Tr><Table.Th>Recorded</Table.Th><Table.Th>Retention until</Table.Th><Table.Th>Org unit</Table.Th><Table.Th>Line</Table.Th><Table.Th>Size</Table.Th></Table.Tr></Table.Thead>
            <Table.Tbody>
              {due.data?.recordings.length === 0 && <Table.Tr><Table.Td colSpan={5}><Text c="dimmed" ta="center" py="md">Nothing due</Text></Table.Td></Table.Tr>}
              {due.data?.recordings.map((r) => (
                <Table.Tr key={r.id} className="clickable-row" onClick={() => nav(`/recordings/${r.id}`)}>
                  <Table.Td><Anchor component={Link} to={`/recordings/${r.id}`} className="row-link" size="sm" onClick={(e) => e.stopPropagation()}>{dateTime(r.start_time)}</Anchor></Table.Td>
                  <Table.Td>{date(r.retention_until)}</Table.Td><Table.Td>{r.org_unit_name}</Table.Td><Table.Td>{r.line_name}</Table.Td><Table.Td>{bytes(r.archive_bytes)}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </Table.ScrollContainer>
      </Card>
    </>
  );
}
