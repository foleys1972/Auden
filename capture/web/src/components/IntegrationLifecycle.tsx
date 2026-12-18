import { Alert, Button, Group, List, Modal, Stack, Text, TextInput, Textarea } from '@mantine/core';
import { IconAlertTriangle, IconArchive } from '@tabler/icons-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../api';
import type { Integration } from '../types';
import { Loading, notifyOk } from './common';
import { date, dateTime } from '../format';

/** What the console says retiring or deleting an integration would do (server/routes/integrations.js retireImpact). */
export interface RetireImpact {
  retired: boolean; recordings: number; archived: number; keptUntil: string | null; onHold: number;
  mappings: number; mappingsEver: number; groups: string[]; wbaFeeds: string[]; servers: number; liveCalls: number; deletable: boolean;
}

/**
 * Retire (stop capturing, keep everything captured) or, for an integration that never recorded anything, delete.
 * Both need the integration's name typed in; retiring needs a reason (kept in the audit log).
 */
export function RetireModal({ integ, onClose }: { integ: Integration; onClose: () => void }) {
  const qc = useQueryClient();
  const nav = useNavigate();
  const [reason, setReason] = useState('');
  const [name, setName] = useState('');
  const imp = useQuery({ queryKey: ['retire-impact', integ.id], queryFn: () => api.get<RetireImpact>(`/api/integrations/${integ.id}/retire-impact`) });
  const del = !!imp.data?.deletable;
  const m = useMutation({
    mutationFn: () => (del
      ? api.del(`/api/integrations/${integ.id}`, { confirmName: name })
      : api.post(`/api/integrations/${integ.id}/retire`, { reason, confirmName: name })),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['integrations'] });
      qc.invalidateQueries({ queryKey: ['integration', integ.id] });
      qc.invalidateQueries({ queryKey: ['topology'] });
      if (del) { notifyOk(`${integ.name} deleted`); nav('/integrations'); } else notifyOk(`${integ.name} retired — its recordings are kept`);
      onClose();
    },
  });
  const d = imp.data;
  return (
    <Modal opened onClose={onClose} size="lg" title={d ? (del ? `Delete ${integ.name}` : `Retire ${integ.name}`) : integ.name}>
      {imp.isLoading || !d ? <Loading /> : (
        <Stack>
          {del ? (
            <Text size="sm">{integ.name} has never recorded anything, so it can be deleted.{d.mappingsEver ? ` Its ${d.mappingsEver} identity mapping(s) are deleted with it.` : ''} This cannot be undone.</Text>
          ) : (
            <>
              <Text size="sm">
                {integ.name} has <b>{d.recordings.toLocaleString()} recording(s)</b>, which must be kept for their retention period, so it cannot be deleted.
                Retiring it stops capture and keeps everything it captured.
              </Text>
              <Alert color="blue" icon={<IconArchive size={18} />} title="Kept, unchanged">
                <List size="sm" spacing={2}>
                  <List.Item>{d.archived.toLocaleString()} archived recording(s){d.keptUntil ? `, the last kept until ${date(d.keptUntil)}` : ''}: search, replay, export and retention work as before.</List.Item>
                  {d.onHold > 0 && <List.Item>{d.onHold} recording(s) on legal hold stay on hold.</List.Item>}
                  <List.Item>Identity mapping history, so past recordings still show whose they are.</List.Item>
                  <List.Item>The integration itself, shown as retired, and the audit trail.</List.Item>
                </List>
              </Alert>
              <Alert color="orange" icon={<IconAlertTriangle size={18} />} title="Stops now">
                <List size="sm" spacing={2}>
                  <List.Item>The integration is disabled{d.servers ? ` and its ${d.servers} server(s) are disabled` : ''}.</List.Item>
                  {d.groups.length > 0 && <List.Item>It leaves recording group {d.groups.join(', ')}: routers refuse new calls from its sources.{d.liveCalls ? ` ${d.liveCalls} call(s) in progress finish recording first.` : ''}</List.Item>}
                  {d.mappings > 0 && <List.Item>Its {d.mappings} current identity mapping(s) end today.</List.Item>}
                  {d.wbaFeeds.length > 0 && <List.Item>WBA feed {d.wbaFeeds.join(', ')} no longer enriches it.</List.Item>}
                </List>
              </Alert>
              <Textarea label="Reason" required autosize value={reason} onChange={(e) => setReason(e.currentTarget.value)} placeholder="e.g. turrets replaced, change CHG-1234" />
            </>
          )}
          <TextInput label={`Type ${integ.name} to confirm`} value={name} onChange={(e) => setName(e.currentTarget.value)} />
          {m.error && <Alert color="red">{(m.error as Error).message}</Alert>}
          <Group justify="flex-end">
            <Button variant="default" onClick={onClose}>Cancel</Button>
            <Button color={del ? 'red' : 'orange'} loading={m.isPending} onClick={() => m.mutate()}
              disabled={name.trim() !== integ.name || (!del && !reason.trim())}>{del ? 'Delete' : 'Retire'}</Button>
          </Group>
        </Stack>
      )}
    </Modal>
  );
}

/** Shown on a retired integration: when and why, what is kept, and Reinstate. */
export function RetiredBanner({ integ }: { integ: Integration }) {
  const qc = useQueryClient();
  const imp = useQuery({ queryKey: ['retire-impact', integ.id], queryFn: () => api.get<RetireImpact>(`/api/integrations/${integ.id}/retire-impact`) });
  const m = useMutation({
    mutationFn: () => api.post(`/api/integrations/${integ.id}/reinstate`, {}),
    onSuccess: () => { notifyOk(`${integ.name} reinstated — it is disabled until you enable it`); qc.invalidateQueries({ queryKey: ['integration', integ.id] }); qc.invalidateQueries({ queryKey: ['integrations'] }); },
  });
  return (
    <Alert color="gray" mb="md" icon={<IconArchive size={18} />} title={`Retired ${integ.retired_at ? dateTime(integ.retired_at) : ''}${integ.retired_by_name ? ` by ${integ.retired_by_name}` : ''}`}>
      <Text size="sm">{integ.retired_reason}</Text>
      <Text size="sm" mt={4}>Nothing is captured from it. {imp.data ? `Its ${imp.data.archived.toLocaleString()} archived recording(s) are kept${imp.data.keptUntil ? ` until ${date(imp.data.keptUntil)}` : ''} and can be searched, replayed and exported as before.` : ''}</Text>
      {m.error && <Text size="sm" c="red">{(m.error as Error).message}</Text>}
      <Button mt="xs" size="xs" variant="default" loading={m.isPending} onClick={() => m.mutate()}>Reinstate</Button>
    </Alert>
  );
}
