import { Alert, Button, Card, Code, Group, Pagination, Select, Table, Text, TextInput, Tooltip } from '@mantine/core';
import { DatePickerInput } from '@mantine/dates';
import { IconDownload, IconLink } from '@tabler/icons-react';
import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query';
import { Fragment, useState } from 'react';
import dayjs from 'dayjs';
import { api, qs } from '../api';
import type { AuditEntry } from '../types';
import { ErrorAlert, Loading, PageHeader, notifyError } from '../components/common';
import { dateTime } from '../format';

export function AuditPage() {
  const [f, setF] = useState({ username: '', action: '', targetId: '', from: '', to: '' });
  const [page, setPage] = useState(1);
  const [expanded, setExpanded] = useState<number | null>(null);
  const actions = useQuery({ queryKey: ['audit-actions'], queryFn: () => api.get<{ actions: string[] }>('/api/audit/actions') });
  const { data, isLoading, error } = useQuery({
    queryKey: ['audit', f, page],
    queryFn: () => api.get<{ entries: AuditEntry[]; total: number; pageSize: number }>(`/api/audit${qs({ ...f, page, pageSize: 100 })}`),
    placeholderData: keepPreviousData,
  });
  const verify = useMutation({ mutationFn: () => api.post<{ ok: boolean; checked: number; brokenAt?: number; problem?: string }>('/api/audit/verify'), onError: notifyError });
  const set = (patch: Partial<typeof f>) => { setF({ ...f, ...patch }); setPage(1); };

  return (
    <>
      <PageHeader title="Audit log" description="Append-only. Each entry's hash covers the previous one, so any change or deletion breaks the chain."
        actions={<Group gap="xs">
          <Tooltip label="Download the entries matching these filters as a spreadsheet (newest first, up to 200,000). The export is audited.">
            <Button variant="default" component="a" href={`/api/audit/export.csv${qs(f)}`} leftSection={<IconDownload size={16} />}
              disabled={!data?.total}>Export CSV</Button>
          </Tooltip>
          <Button variant="light" leftSection={<IconLink size={16} />} onClick={() => verify.mutate()} loading={verify.isPending}>Verify chain</Button>
        </Group>} />
      {verify.data && (verify.data.ok
        ? <Alert color="green" mb="md">Chain intact — all {verify.data.checked.toLocaleString()} entries verified.</Alert>
        : <Alert color="red" mb="md" title="Audit chain broken">Entry #{verify.data.brokenAt}: {verify.data.problem} ({verify.data.checked} entries verified before it).</Alert>)}
      <Card withBorder mb="md">
        <Group grow align="flex-end" wrap="wrap">
          <TextInput label="User" value={f.username} onChange={(e) => set({ username: e.currentTarget.value })} />
          <Select label="Action" searchable clearable data={actions.data?.actions || []} value={f.action || null} onChange={(v) => set({ action: v || '' })} />
          <TextInput label="Target id" description="recording UUID, user id, hold id…" value={f.targetId} onChange={(e) => set({ targetId: e.currentTarget.value.trim() })} />
          <DatePickerInput type="range" label="Date" clearable value={[f.from ? new Date(f.from) : null, f.to ? new Date(f.to) : null]}
            onChange={([a, b]) => set({ from: a ? dayjs(a).startOf('day').toISOString() : '', to: b ? dayjs(b).endOf('day').toISOString() : '' })} />
        </Group>
      </Card>
      <ErrorAlert error={error} />
      {isLoading ? <Loading /> : (
        <Card withBorder p={0}>
          <Table.ScrollContainer minWidth={900}>
            <Table>
              <Table.Thead><Table.Tr><Table.Th>#</Table.Th><Table.Th>Time</Table.Th><Table.Th>User</Table.Th><Table.Th>IP</Table.Th><Table.Th>Action</Table.Th><Table.Th>Target</Table.Th></Table.Tr></Table.Thead>
              <Table.Tbody>
                {data?.entries.map((e) => (
                  <Fragment key={e.id}>
                    <Table.Tr className="clickable-row" onClick={() => setExpanded(expanded === e.id ? null : e.id)}>
                      <Table.Td><Text size="xs" c="dimmed">{e.id}</Text></Table.Td>
                      <Table.Td><Text size="sm">{dateTime(e.at)}</Text></Table.Td>
                      <Table.Td>{e.username}</Table.Td>
                      <Table.Td><Text size="xs">{e.ip}</Text></Table.Td>
                      <Table.Td><Text size="sm" className="mono">{e.action}</Text></Table.Td>
                      <Table.Td><Text size="xs" className="mono">{e.target_type ? `${e.target_type}: ${e.target_id}` : ''}</Text></Table.Td>
                    </Table.Tr>
                    {expanded === e.id && (
                      <Table.Tr>
                        <Table.Td colSpan={6}>
                          <Code block>{JSON.stringify(e.details, null, 2)}</Code>
                          <Text size="xs" c="dimmed" mt={4} className="mono">hash {e.hash}</Text>
                        </Table.Td>
                      </Table.Tr>
                    )}
                  </Fragment>
                ))}
              </Table.Tbody>
            </Table>
          </Table.ScrollContainer>
        </Card>
      )}
      {data && data.total > data.pageSize && (
        <Group justify="center" mt="md"><Pagination total={Math.ceil(data.total / data.pageSize)} value={page} onChange={setPage} /></Group>
      )}
    </>
  );
}
