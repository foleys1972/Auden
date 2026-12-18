import { Alert, Badge, Center, Group, Loader, Select, Stack, Text, Title, type SelectProps } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconAlertTriangle, IconLock } from '@tabler/icons-react';
import { useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { api } from '../api';
import type { OrgUnit } from '../types';
import { LINE_TYPE_COLOR, LINE_TYPE_LABEL, ORG_TYPE_LABEL } from '../format';

export function PageHeader({ title, description, actions }: { title: string; description?: ReactNode; actions?: ReactNode }) {
  return (
    <Group justify="space-between" align="flex-start" mb="md" wrap="wrap" gap="sm">
      <div>
        <Title order={2}>{title}</Title>
        {description && <Text c="dimmed" size="sm" mt={4}>{description}</Text>}
      </div>
      {actions && <Group gap="xs">{actions}</Group>}
    </Group>
  );
}

export const Loading = () => <Center py="xl"><Loader /></Center>;

export function ErrorAlert({ error }: { error: unknown }) {
  if (!error) return null;
  return (
    <Alert color="red" icon={<IconAlertTriangle size={18} />} title="Something went wrong" my="sm">
      {error instanceof Error ? error.message : String(error)}
    </Alert>
  );
}

export function NoAccess() {
  return (
    <Center py={80}>
      <Stack align="center" gap="xs">
        <IconLock size={36} />
        <Title order={3}>No access</Title>
        <Text c="dimmed">Your role does not include this area.</Text>
      </Stack>
    </Center>
  );
}

export const notifyOk = (message: string) => notifications.show({ color: 'green', message });
export const notifyError = (err: unknown) => notifications.show({ color: 'red', title: 'Error', message: err instanceof Error ? err.message : String(err) });

export const LineTypeBadge = ({ type }: { type: string | null }) => (type
  ? <Badge size="sm" variant="light" color={LINE_TYPE_COLOR[type]}>{LINE_TYPE_LABEL[type]}</Badge>
  : <Text size="sm" c="dimmed">—</Text>);

export function useOrgUnits() {
  return useQuery({
    queryKey: ['org-units'],
    queryFn: () => api.get<{ units: OrgUnit[]; roots: number[]; rootId: number | null; types: string[] }>('/api/org/units'),
    staleTime: 60_000,
  });
}

/** Org units as an indented, depth-first list for selects (one tree per granted root). */
export function orgOptions(units: OrgUnit[], roots: number[]) {
  const children = new Map<number | null, OrgUnit[]>();
  for (const u of units) {
    const k = u.parent_id;
    if (!children.has(k)) children.set(k, []);
    children.get(k)!.push(u);
  }
  const out: { value: string; label: string }[] = [];
  const walk = (u: OrgUnit, depth: number) => {
    out.push({ value: String(u.id), label: `${'   '.repeat(depth)}${u.name} · ${ORG_TYPE_LABEL[u.type]}` });
    for (const c of (children.get(u.id) || []).sort((a, b) => a.name.localeCompare(b.name))) walk(c, depth + 1);
  };
  for (const id of roots) {
    const root = units.find((u) => u.id === id);
    if (root) walk(root, 0);
  }
  return out;
}

export function OrgUnitSelect(props: Omit<SelectProps, 'data'>) {
  const { data } = useOrgUnits();
  return <Select searchable placeholder="Any" data={data ? orgOptions(data.units, data.roots) : []} {...props} />;
}

/** Trader picker options: current people first, then leavers in their own group (for finding their records). */
export function traderOptions(list: { id: number; display_name: string; login: string; left_at: string | null }[] | undefined) {
  const all = list || [];
  const opt = (t: (typeof all)[number]) => ({ value: String(t.id), label: `${t.display_name} (${t.login})${t.left_at ? ` — left ${t.left_at.slice(0, 10)}` : ''}` });
  const current = all.filter((t) => !t.left_at).map(opt);
  const left = all.filter((t) => t.left_at).map(opt);
  return left.length ? [{ group: 'Current', items: current }, { group: 'Left the organisation', items: left }] : current;
}

/** Mantine Select options from a list. */
export const options = <T,>(list: T[] | undefined, value: (t: T) => number | string, label: (t: T) => string) =>
  (list || []).map((t) => ({ value: String(value(t)), label: label(t) }));
