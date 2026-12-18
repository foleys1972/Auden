import {
  Alert, Badge, Button, Card, Group, Modal, NumberInput, PasswordInput, Select, SimpleGrid, Stack, Switch, Table, Tabs, TagsInput, Text, TextInput, UnstyledButton,
} from '@mantine/core';
import { AudenProducts, ImportManagers, RecordersTab, isImportedType, useJoinRequests } from './RecordersTab';
import { IconPlug, IconPlus } from '@tabler/icons-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../api';
import type { Integration, IntegrationField, IntegrationType } from '../types';
import { ErrorAlert, Loading, OrgUnitSelect, PageHeader } from '../components/common';

export const HEALTH_COLOR: Record<string, string> = { up: 'green', degraded: 'yellow', down: 'red', error: 'red', unknown: 'gray', disabled: 'gray' };

export function useIntegrationTypes() {
  return useQuery({
    queryKey: ['integration-types'],
    queryFn: () => api.get<{ types: IntegrationType[]; modes: Record<string, string> }>('/api/integrations/types'),
    staleTime: Infinity,
  });
}

/** Renders an integration type's settings. Secrets are write-only: blank keeps the stored value. */
export function SettingsFields({ fields, config, secrets, secretsSet, onConfig, onSecrets }: {
  fields: IntegrationField[]; config: Record<string, any>; secrets: Record<string, string>; secretsSet: Record<string, boolean>;
  onConfig: (c: Record<string, any>) => void; onSecrets: (s: Record<string, string>) => void;
}) {
  return (
    <>
      {fields.map((f) => {
        const label = f.label + (f.required && f.type !== 'secret' ? ' *' : '');
        const value = config[f.key] ?? f.default ?? '';
        if (f.type === 'secret') {
          return (
            <PasswordInput key={f.key} label={label} autoComplete="new-password" value={secrets[f.key] || ''}
              onChange={(e) => onSecrets({ ...secrets, [f.key]: e.currentTarget.value })}
              placeholder={secretsSet[f.key] ? '•••••••• stored — leave blank to keep' : ''}
              description={secretsSet[f.key] ? 'Stored encrypted. Type a new value only to replace it.' : f.required ? 'Required. Stored encrypted and never shown again.' : undefined} />
          );
        }
        if (f.type === 'bool') return <Switch key={f.key} label={f.label} description={f.description} checked={!!value} onChange={(e) => onConfig({ ...config, [f.key]: e.currentTarget.checked })} />;
        if (f.type === 'number') return <NumberInput key={f.key} label={label} description={f.description} min={f.min} max={f.max} value={value as number} onChange={(v) => onConfig({ ...config, [f.key]: v })} />;
        if (f.type === 'select') return <Select key={f.key} label={label} data={f.options || []} value={String(value)} allowDeselect={false} onChange={(v) => onConfig({ ...config, [f.key]: v })} />;
        if (f.type === 'tags') return <TagsInput key={f.key} label={label} description={f.description} value={(value as string[]) || []} onChange={(v) => onConfig({ ...config, [f.key]: v })} />;
        return <TextInput key={f.key} label={label} description={f.description} placeholder={f.placeholder} value={String(value)} onChange={(e) => onConfig({ ...config, [f.key]: e.currentTarget.value })} />;
      })}
    </>
  );
}

function AddIntegrationModal({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const nav = useNavigate();
  const { data } = useIntegrationTypes();
  const [type, setType] = useState<IntegrationType | null>(null);
  const [name, setName] = useState('');
  const [orgUnitId, setOrgUnitId] = useState<string | null>(null);
  const [config, setConfig] = useState<Record<string, any>>({});
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  const [firstServer, setFirstServer] = useState('');
  const m = useMutation({
    mutationFn: () => api.post<{ id: number }>('/api/integrations', {
      type: type!.key, name, orgUnitId: Number(orgUnitId), enabled: false, config, secrets,
      endpoints: type!.pool && firstServer.trim() ? [{ name: 'server-1', address: firstServer.trim(), priority: 1 }] : [],
    }),
    onSuccess: (r) => { qc.invalidateQueries({ queryKey: ['integrations'] }); onClose(); nav(`/integrations/${r.id}`); },
  });

  return (
    <Modal opened onClose={onClose} title={type ? `New ${type.label} integration` : 'Add integration'} size="lg">
      {!type ? (
        <SimpleGrid cols={{ base: 1, sm: 2 }}>
          {data?.types.map((t) => (
            <UnstyledButton key={t.key} onClick={() => setType(t)}>
              <Card withBorder h="100%" className="clickable-row">
                <Text fw={600}>{t.label}</Text>
                <Text size="xs" c="dimmed" mt={4}>{t.description}</Text>
                <Text size="xs" mt={6}>Maps: {t.identityKinds.map((k) => k.label).join(', ')}</Text>
                <Text size="xs" c="dimmed">{t.pool ? `Server pool: ${t.pool.modes.join(' / ').replace('_', ' ')}` : 'Cloud service — no servers'}</Text>
              </Card>
            </UnstyledButton>
          ))}
        </SimpleGrid>
      ) : (
        <Stack>
          <TextInput label="Name" required placeholder="e.g. New York CUCM" value={name} onChange={(e) => setName(e.currentTarget.value)} data-autofocus />
          <OrgUnitSelect label="Serves org unit" description="Who can manage it, and the default scope for its calls" value={orgUnitId} onChange={setOrgUnitId} allowDeselect={false} required />
          {type.pool && (
            <TextInput label={`First server — ${type.pool.addressLabel}`} description={`Add more ${type.pool.label.toLowerCase()} after saving`} placeholder={type.pool.placeholder}
              value={firstServer} onChange={(e) => setFirstServer(e.currentTarget.value)} />
          )}
          <SettingsFields fields={type.fields} config={config} secrets={secrets} secretsSet={{}} onConfig={setConfig} onSecrets={setSecrets} />
          <Alert color="blue" variant="light">The integration is created disabled. Add its servers and identity mappings, then enable it.</Alert>
          {m.error && <Alert color="red">{(m.error as Error).message}</Alert>}
          <Group justify="space-between">
            <Button variant="subtle" onClick={() => setType(null)}>← Choose another type</Button>
            <Group><Button variant="default" onClick={onClose}>Cancel</Button><Button onClick={() => m.mutate()} loading={m.isPending} disabled={!name.trim() || !orgUnitId}>Create</Button></Group>
          </Group>
        </Stack>
      )}
    </Modal>
  );
}

export function IntegrationsPage() {
  const nav = useNavigate();
  const types = useIntegrationTypes();
  const [adding, setAdding] = useState(false);
  const [showRetired, setShowRetired] = useState(false);
  const { data, isLoading, error } = useQuery({ queryKey: ['integrations'], queryFn: () => api.get<{ integrations: Integration[] }>('/api/integrations') });
  const label = (t: string) => types.data?.types.find((x) => x.key === t)?.label || t;
  const joins = useJoinRequests();
  const waiting = (joins.data?.requests || []).filter((j) => j.status === 'pending').length;

  return (
    <>
      <PageHeader title="Integrations" description="Call sources, and the Auden products that write to or read this archive." />
      <Tabs defaultValue="integrations">
        <Tabs.List mb="md">
          <Tabs.Tab value="integrations">Integrations</Tabs.Tab>
          <Tabs.Tab value="recorders" rightSection={waiting ? <Badge size="xs" color="orange" circle>{waiting}</Badge> : null}>Recorders</Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="recorders"><RecordersTab /></Tabs.Panel>
        <Tabs.Panel value="integrations">
      <AudenProducts />
      <ImportManagers />
      <Group justify="space-between" mb="sm">
        <Text size="sm" c="dimmed">Each integration has a pool of servers and a list of identities (extensions, logins, turrets…) mapped to people.</Text>
        <Group gap="md">
          {(data?.integrations || []).some((i) => i.retired_at) && (
            <Switch size="xs" label={`Show retired (${(data?.integrations || []).filter((i) => i.retired_at).length})`} checked={showRetired} onChange={(e) => setShowRetired(e.currentTarget.checked)} />
          )}
          <Button size="xs" leftSection={<IconPlus size={14} />} onClick={() => setAdding(true)}>Add integration</Button>
        </Group>
      </Group>
      <ErrorAlert error={error} />
      {isLoading ? <Loading /> : (
        <Card withBorder p={0}>
          <Table.ScrollContainer minWidth={900}>
            <Table>
              <Table.Thead><Table.Tr><Table.Th>Name</Table.Th><Table.Th>Type</Table.Th><Table.Th>Org unit</Table.Th><Table.Th>Import manager</Table.Th><Table.Th>Servers</Table.Th><Table.Th>Health</Table.Th><Table.Th>Mapped identities</Table.Th><Table.Th>Unmapped</Table.Th></Table.Tr></Table.Thead>
              <Table.Tbody>
                {data?.integrations.length === 0 && (
                  <Table.Tr><Table.Td colSpan={8}>
                    <Stack align="center" py="lg" gap="xs"><IconPlug size={28} /><Text c="dimmed">No integrations yet.</Text><Button size="xs" onClick={() => setAdding(true)}>Add the first one</Button></Stack>
                  </Table.Td></Table.Tr>
                )}
                {data?.integrations.filter((i) => showRetired || !i.retired_at).map((i) => (
                  <Table.Tr key={i.id} className="clickable-row" onClick={() => nav(`/integrations/${i.id}`)}>
                    <Table.Td><Text component={Link} to={`/integrations/${i.id}`} className="row-link" fw={500} size="sm" onClick={(e) => e.stopPropagation()}>{i.name}</Text></Table.Td>
                    <Table.Td><Text size="sm">{label(i.type)}</Text></Table.Td>
                    <Table.Td><Text size="sm">{i.org_unit_name}</Text></Table.Td>
                    <Table.Td>{isImportedType(i.type)
                      ? (i.importer_name ? <Text size="sm">{i.importer_name}</Text> : <Badge color="orange" variant="light">Not assigned</Badge>)
                      : <Text size="sm" c="dimmed">—</Text>}</Table.Td>
                    <Table.Td><Text size="sm">{i.endpoints.length ? `${i.endpoints.length} · ${i.pool_mode.replace('_', ' ')}` : '—'}</Text></Table.Td>
                    <Table.Td>{i.retired_at
                      ? <Badge color="gray" variant="filled">Retired · {(i.recordings || 0).toLocaleString()} recordings kept</Badge>
                      : <Badge color={HEALTH_COLOR[i.health.state]} variant="light">{i.health.label}</Badge>}</Table.Td>
                    <Table.Td>{i.identities}</Table.Td>
                    <Table.Td>{i.unmapped
                      ? <Badge component={Link} to={`/integrations/${i.id}?tab=unmapped`} color="orange" onClick={(e) => e.stopPropagation()}>{i.unmapped} to allocate</Badge>
                      : <Text size="sm" c="dimmed">0</Text>}</Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          </Table.ScrollContainer>
        </Card>
      )}
        </Tabs.Panel>
      </Tabs>
      {adding && <AddIntegrationModal onClose={() => setAdding(false)} />}
    </>
  );
}
