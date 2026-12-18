import { Alert, Anchor, Badge, Button, Card, Group, Modal, Pagination, Stack, Table, Text, Textarea, Title } from '@mantine/core';
import { IconArrowLeft } from '@tabler/icons-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api } from '../api';
import { useAuth } from '../auth';
import type { Hold } from '../types';
import { ErrorAlert, Loading, notifyOk } from '../components/common';
import { date, dateTime, duration } from '../format';
import { describeScope } from './HoldsPage';

interface Item { id: number; uuid: string; start_time: string; duration_ms: number; status: string; counterparty: string | null; retention_until: string; line_name: string | null; trader_name: string | null; added_at: string }

export function HoldDetailPage() {
  const id = Number(useParams().id);
  const nav = useNavigate();
  const qc = useQueryClient();
  const { can } = useAuth();
  const [page, setPage] = useState(1);
  const [releasing, setReleasing] = useState(false);
  const [reason, setReason] = useState('');
  const { data, isLoading, error } = useQuery({
    queryKey: ['hold', id, page],
    queryFn: () => api.get<{ hold: Hold; items: Item[]; total: number }>(`/api/holds/${id}?page=${page}`),
  });
  const release = useMutation({
    mutationFn: () => api.post(`/api/holds/${id}/release`, { reason }),
    onSuccess: () => { notifyOk('Hold released'); setReleasing(false); qc.invalidateQueries(); },
  });
  if (isLoading) return <Loading />;
  if (error || !data) return <ErrorAlert error={error} />;
  const h = data.hold;
  const pastRetention = data.items.filter((i) => new Date(i.retention_until) < new Date()).length;

  return (
    <>
      <Button variant="subtle" size="xs" mb="sm" leftSection={<IconArrowLeft size={14} />} onClick={() => nav('/holds')}>All holds</Button>
      <Card withBorder mb="md">
        <Group justify="space-between" align="flex-start">
          <div>
            <Group gap="xs"><Title order={3}>{h.name}</Title><Badge color={h.status === 'active' ? 'orange' : 'gray'}>{h.status}</Badge></Group>
            {h.case_ref && <Text size="sm" className="mono">Case: {h.case_ref}</Text>}
            <Text size="sm" mt="xs">{h.reason}</Text>
            <Text size="sm" c="dimmed" mt="xs">Scope: {describeScope(h.scope)}</Text>
            <Text size="sm" c="dimmed">Created {dateTime(h.created_at)} by {h.created_by_name}</Text>
            {h.status === 'released' && <Text size="sm" c="dimmed">Released {dateTime(h.released_at)} by {h.released_by_name}: {h.release_reason}</Text>}
          </div>
          {h.status === 'active' && can('holds.manage') && <Button color="red" variant="light" onClick={() => setReleasing(true)}>Release hold</Button>}
        </Group>
      </Card>
      <Title order={5} mb="xs">{data.total} recordings{pastRetention ? ` · ${pastRetention} on this page are kept only because of holds` : ''}</Title>
      <Card withBorder p={0}>
        <Table.ScrollContainer minWidth={700}>
          <Table>
            <Table.Thead><Table.Tr><Table.Th>Start</Table.Th><Table.Th>Duration</Table.Th><Table.Th>Trader</Table.Th><Table.Th>Line</Table.Th><Table.Th>Counterparty</Table.Th><Table.Th>Retention until</Table.Th></Table.Tr></Table.Thead>
            <Table.Tbody>
              {data.items.map((i) => (
                <Table.Tr key={i.id} className="clickable-row" onClick={() => nav(`/recordings/${i.id}`)}>
                  <Table.Td><Anchor component={Link} to={`/recordings/${i.id}`} className="row-link" size="sm" onClick={(e) => e.stopPropagation()}>{dateTime(i.start_time)}</Anchor></Table.Td>
                  <Table.Td>{duration(i.duration_ms)}</Table.Td><Table.Td>{i.trader_name}</Table.Td>
                  <Table.Td>{i.line_name}</Table.Td><Table.Td>{i.counterparty}</Table.Td>
                  <Table.Td c={new Date(i.retention_until) < new Date() ? 'orange' : undefined}>{date(i.retention_until)}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </Table.ScrollContainer>
      </Card>
      {data.total > 100 && <Group justify="center" mt="md"><Pagination total={Math.ceil(data.total / 100)} value={page} onChange={setPage} /></Group>}
      <Modal opened={releasing} onClose={() => setReleasing(false)} title="Release legal hold">
        <Stack>
          <Alert color="orange">Recordings past their retention date will become eligible for purge unless another hold covers them.</Alert>
          <Textarea label="Reason for release" required autosize minRows={2} value={reason} onChange={(e) => setReason(e.currentTarget.value)} />
          {release.error && <Alert color="red">{(release.error as Error).message}</Alert>}
          <Group justify="flex-end"><Button variant="default" onClick={() => setReleasing(false)}>Cancel</Button>
            <Button color="red" onClick={() => release.mutate()} loading={release.isPending} disabled={!reason.trim()}>Release</Button></Group>
        </Stack>
      </Modal>
    </>
  );
}
