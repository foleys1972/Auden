import { ActionIcon, Alert, Badge, Button, Card, Code, Group, Modal, Stack, Table, Text, Textarea, Tooltip } from '@mantine/core';
import { modals } from '@mantine/modals';
import { IconCheck, IconDownload, IconLock, IconTrash, IconX } from '@tabler/icons-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import type { ExportRow } from '../types';
import { ErrorAlert, Loading, PageHeader, notifyError, notifyOk } from '../components/common';
import { bytes, dateTime } from '../format';

const STATUS_COLOR: Record<string, string> = { pending: 'blue', building: 'blue', ready: 'green', failed: 'red', expired: 'gray' };
const APPROVAL: Record<string, { label: string; color: string } | null> = {
  not_required: null,
  pending: { label: 'awaiting approval', color: 'yellow' },
  approved: { label: 'approved', color: 'green' },
  rejected: { label: 'rejected', color: 'red' },
};

function DecideModal({ ex, approve, onClose }: { ex: ExportRow; approve: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const [note, setNote] = useState('');
  const m = useMutation({
    mutationFn: () => api.post(`/api/exports/${ex.id}/${approve ? 'approve' : 'reject'}`, { note }),
    onSuccess: () => { notifyOk(approve ? 'Export approved' : 'Export rejected'); qc.invalidateQueries({ queryKey: ['exports'] }); onClose(); },
  });
  return (
    <Modal opened onClose={onClose} title={approve ? 'Approve export' : 'Reject export'}>
      <Stack>
        <Text size="sm"><b>{ex.requested_by_name}</b> asked to export <b>{ex.recordings}</b> recording{ex.recordings === 1 ? '' : 's'} on {dateTime(ex.created_at)}.</Text>
        <Card withBorder p="xs"><Text size="sm">{ex.reason}</Text></Card>
        <Textarea label={approve ? 'Note (optional)' : 'Reason for rejecting'} required={!approve} autosize minRows={2} value={note} onChange={(e) => setNote(e.currentTarget.value)} />
        {m.error && <Alert color="red">{(m.error as Error).message}</Alert>}
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>Cancel</Button>
          <Button color={approve ? 'green' : 'red'} onClick={() => m.mutate()} loading={m.isPending} disabled={!approve && !note.trim()}>{approve ? 'Approve' : 'Reject'}</Button>
        </Group>
      </Stack>
    </Modal>
  );
}

export function ExportsPage() {
  const qc = useQueryClient();
  const [deciding, setDeciding] = useState<{ ex: ExportRow; approve: boolean } | null>(null);
  const { data, isLoading, error } = useQuery({
    queryKey: ['exports'],
    queryFn: () => api.get<{ exports: ExportRow[]; settings: { expiryDays: number; requireApproval: boolean } }>('/api/exports'),
    refetchInterval: (q) => (q.state.data?.exports.some((e) => e.status === 'pending' || e.status === 'building' || e.approval_status === 'pending') ? 3000 : false),
  });
  const remove = (e: ExportRow) => modals.openConfirmModal({
    title: 'Delete export file?', labels: { confirm: 'Delete', cancel: 'Cancel' }, confirmProps: { color: 'red' },
    children: <Text size="sm">The ZIP is deleted now; the export record stays in the audit trail.</Text>,
    onConfirm: () => api.del(`/api/exports/${e.id}`).then(() => { notifyOk('Export deleted'); qc.invalidateQueries({ queryKey: ['exports'] }); }).catch(notifyError),
  });
  const waiting = data?.exports.filter((e) => e.can_approve) || [];

  return (
    <>
      <PageHeader title="Exports" description={<>Evidence bundles are created from <Link to="/recordings">Search</Link> or a recording page. Only the requester can download; files are deleted after {data?.settings.expiryDays ?? 7} days.{data?.settings.requireApproval && ' Exports need a second person’s approval.'}</>} />
      <ErrorAlert error={error} />
      {waiting.length > 0 && <Alert color="yellow" mb="md" title={`${waiting.length} export${waiting.length === 1 ? '' : 's'} waiting for your approval`}>Review the reason before approving. You cannot approve your own exports.</Alert>}
      {isLoading ? <Loading /> : (
        <Card withBorder p={0}>
          <Table.ScrollContainer minWidth={1000}>
            <Table>
              <Table.Thead><Table.Tr><Table.Th>Requested</Table.Th><Table.Th>By</Table.Th><Table.Th>Reason</Table.Th><Table.Th>Recordings</Table.Th><Table.Th>Status</Table.Th><Table.Th>File</Table.Th><Table.Th>Expires</Table.Th><Table.Th /></Table.Tr></Table.Thead>
              <Table.Tbody>
                {data?.exports.length === 0 && <Table.Tr><Table.Td colSpan={8}><Text c="dimmed" ta="center" py="lg">No exports yet</Text></Table.Td></Table.Tr>}
                {data?.exports.map((e) => {
                  const appr = APPROVAL[e.approval_status];
                  return (
                    <Table.Tr key={e.id}>
                      <Table.Td><Text size="sm">{dateTime(e.created_at)}</Text></Table.Td>
                      <Table.Td>{e.requested_by_name}</Table.Td>
                      <Table.Td maw={280}><Text size="sm" lineClamp={2}>{e.reason}</Text></Table.Td>
                      <Table.Td>{e.recordings}</Table.Td>
                      <Table.Td>
                        <Group gap={4}>
                          <Badge color={STATUS_COLOR[e.status]}>{e.status === 'ready' ? 'built' : e.status}</Badge>
                          {appr && <Badge color={appr.color} variant="light">{appr.label}</Badge>}
                        </Group>
                        {e.error && <Text size="xs" c="red">{e.error}</Text>}
                        {e.decided_by_name && <Text size="xs" c="dimmed">{e.approval_status} by {e.decided_by_name}{e.decision_note ? `: ${e.decision_note}` : ''}</Text>}
                      </Table.Td>
                      <Table.Td>
                        {e.size_bytes != null && (
                          <Group gap={4}>
                            {e.encrypted && <Tooltip label="AES-256 encrypted — open with 7-Zip or WinZip"><IconLock size={14} role="img" aria-label="Encrypted" /></Tooltip>}
                            <Text size="sm">{bytes(e.size_bytes)}</Text>
                          </Group>
                        )}
                        {e.sha256 && <Tooltip label={e.sha256}><Code>{e.sha256.slice(0, 12)}…</Code></Tooltip>}
                        {e.download_count > 0 && <Text size="xs" c="dimmed">downloaded {e.download_count}×</Text>}
                      </Table.Td>
                      <Table.Td><Text size="sm">{e.status === 'ready' ? dateTime(e.expires_at) : '—'}</Text></Table.Td>
                      <Table.Td>
                        <Group gap={4} wrap="nowrap" justify="flex-end">
                          {e.can_approve && (
                            <>
                              <Button size="xs" color="green" leftSection={<IconCheck size={14} />} onClick={() => setDeciding({ ex: e, approve: true })}>Approve</Button>
                              <Button size="xs" color="red" variant="light" leftSection={<IconX size={14} />} onClick={() => setDeciding({ ex: e, approve: false })}>Reject</Button>
                            </>
                          )}
                          {e.can_download && (
                            <Button size="xs" component="a" href={`/api/exports/${e.id}/download`} leftSection={<IconDownload size={14} />}
                              onClick={() => setTimeout(() => qc.invalidateQueries({ queryKey: ['exports'] }), 1500)}>Download</Button>
                          )}
                          {e.can_delete && <ActionIcon variant="subtle" color="red" onClick={() => remove(e)} aria-label="Delete export file"><IconTrash size={16} /></ActionIcon>}
                        </Group>
                      </Table.Td>
                    </Table.Tr>
                  );
                })}
              </Table.Tbody>
            </Table>
          </Table.ScrollContainer>
        </Card>
      )}
      {deciding && <DecideModal ex={deciding.ex} approve={deciding.approve} onClose={() => setDeciding(null)} />}
    </>
  );
}
