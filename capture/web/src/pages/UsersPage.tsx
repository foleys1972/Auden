import {
  ActionIcon, Alert, Badge, Button, Card, Checkbox, Group, Menu, Modal, PasswordInput, Select, SimpleGrid, Stack, Table, Tabs, Text, TextInput, Textarea, Title,
} from '@mantine/core';
import { modals } from '@mantine/modals';
import { IconDots, IconPlus, IconTrash } from '@tabler/icons-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { api } from '../api';
import { useAuth } from '../auth';
import type { Grant, PermissionDef, RoleRow, UserRow } from '../types';
import { ErrorAlert, Loading, OrgUnitSelect, PageHeader, notifyError, notifyOk, useOrgUnits } from '../components/common';
import { dateTime } from '../format';

const useRoles = () => useQuery({ queryKey: ['roles'], queryFn: () => api.get<{ roles: RoleRow[] }>('/api/users/roles') });
const usePermissionDefs = () => useQuery({ queryKey: ['permission-defs'], queryFn: () => api.get<{ permissions: PermissionDef[] }>('/api/users/permissions'), staleTime: Infinity });

/** Edits a list of role × org unit grants. Grants outside the admin's units are shown read-only. */
function GrantsEditor({ grants, onChange }: { grants: Grant[]; onChange: (g: Grant[]) => void }) {
  const roles = useRoles();
  const roleOptions = (roles.data?.roles || []).map((r) => ({ value: String(r.id), label: r.name }));
  const set = (i: number, patch: Partial<Grant>) => onChange(grants.map((g, j) => (j === i ? { ...g, ...patch } : g)));
  return (
    <Stack gap="xs">
      {grants.length === 0 && <Text size="sm" c="dimmed">No access yet — the user can sign in but will see nothing.</Text>}
      {grants.map((g, i) => (g.editable === false ? (
        <Group key={i} gap="xs"><Badge variant="outline" color="gray">{g.role} · {g.orgUnit}</Badge><Text size="xs" c="dimmed">managed by another administrator</Text></Group>
      ) : (
        <Group key={i} gap="xs" wrap="nowrap" align="flex-end">
          <Select style={{ flex: 1 }} label={i === 0 ? 'Role' : undefined} data={roleOptions} value={g.roleId ? String(g.roleId) : null}
            onChange={(v) => set(i, { roleId: Number(v) })} allowDeselect={false} placeholder="Choose role" />
          <OrgUnitSelect style={{ flex: 1 }} label={i === 0 ? 'On org unit (and everything below)' : undefined} value={g.orgUnitId ? String(g.orgUnitId) : null}
            onChange={(v) => set(i, { orgUnitId: Number(v) })} allowDeselect={false} placeholder="Choose unit" />
          <ActionIcon variant="subtle" color="red" size="lg" onClick={() => onChange(grants.filter((_, j) => j !== i))} aria-label="Remove this grant"><IconTrash size={16} /></ActionIcon>
        </Group>
      )))}
      <Group><Button size="xs" variant="light" leftSection={<IconPlus size={14} />} onClick={() => onChange([...grants, { roleId: 0, orgUnitId: 0, editable: true }])}>Add access</Button></Group>
    </Stack>
  );
}

function UserModal({ user, onClose }: { user?: UserRow; onClose: () => void }) {
  const qc = useQueryClient();
  const [f, setF] = useState({ username: user?.username || '', displayName: user?.display_name || '', email: user?.email || '', orgUnitId: user ? String(user.org_unit_id) : null as string | null, password: '' });
  const [grants, setGrants] = useState<Grant[]>(user?.grants || []);
  const editable = grants.filter((g) => g.editable !== false);
  const incomplete = editable.some((g) => !g.roleId || !g.orgUnitId);
  const m = useMutation({
    mutationFn: async () => {
      const g = editable.map((x) => ({ roleId: x.roleId, orgUnitId: x.orgUnitId }));
      if (user) {
        await api.patch(`/api/users/${user.id}`, { displayName: f.displayName, email: f.email, orgUnitId: Number(f.orgUnitId) });
        await api.put(`/api/users/${user.id}/grants`, { grants: g });
      } else {
        await api.post('/api/users', { ...f, orgUnitId: Number(f.orgUnitId), grants: g });
      }
    },
    onSuccess: () => { notifyOk(user ? 'User updated' : 'User created — they must change the password at first sign-in'); qc.invalidateQueries({ queryKey: ['users'] }); onClose(); },
  });
  return (
    <Modal opened onClose={onClose} title={user ? `Edit ${user.username}` : 'New user'} size="lg">
      <Stack>
        <SimpleGrid cols={{ base: 1, sm: 2 }}>
          <TextInput label="Username" required disabled={!!user} value={f.username} onChange={(e) => setF({ ...f, username: e.currentTarget.value })} />
          <TextInput label="Display name" required value={f.displayName} onChange={(e) => setF({ ...f, displayName: e.currentTarget.value })} />
          <TextInput label="Email" value={f.email} onChange={(e) => setF({ ...f, email: e.currentTarget.value })} />
          <OrgUnitSelect label="Home org unit" description="Where the user belongs; access comes from the grants below" value={f.orgUnitId} onChange={(v) => setF({ ...f, orgUnitId: v })} allowDeselect={false} required />
        </SimpleGrid>
        {!user && <PasswordInput label="Initial password" description="At least 12 characters; must be changed at first sign-in" required value={f.password} onChange={(e) => setF({ ...f, password: e.currentTarget.value })} autoComplete="new-password" />}
        <div>
          <Title order={6} mb={4}>Access</Title>
          <Text size="xs" c="dimmed" mb="xs">Each line gives a role on an org unit and everything below it. Combine lines for different rights in different places — e.g. Supervisor on Rates and Auditor on FX.</Text>
          <GrantsEditor grants={grants} onChange={setGrants} />
        </div>
        {m.error && <Alert color="red">{(m.error as Error).message}</Alert>}
        <Group justify="flex-end"><Button variant="default" onClick={onClose}>Cancel</Button><Button onClick={() => m.mutate()} loading={m.isPending} disabled={!f.orgUnitId || incomplete}>Save</Button></Group>
      </Stack>
    </Modal>
  );
}

function ResetModal({ user, onClose }: { user: UserRow; onClose: () => void }) {
  const [password, setPassword] = useState('');
  const m = useMutation({
    mutationFn: () => api.post(`/api/users/${user.id}/reset-password`, { password }),
    onSuccess: () => { notifyOk('Password reset — the user must change it at next sign-in'); onClose(); },
    onError: notifyError,
  });
  return (
    <Modal opened onClose={onClose} title={`Reset password for ${user.username}`}>
      <Stack>
        <PasswordInput label="Temporary password" value={password} onChange={(e) => setPassword(e.currentTarget.value)} autoComplete="new-password" />
        <Group justify="flex-end"><Button variant="default" onClick={onClose}>Cancel</Button><Button onClick={() => m.mutate()} loading={m.isPending}>Reset</Button></Group>
      </Stack>
    </Modal>
  );
}

function RoleModal({ role, copyFrom, onClose }: { role?: RoleRow; copyFrom?: RoleRow; onClose: () => void }) {
  const qc = useQueryClient();
  const defs = usePermissionDefs();
  const { can } = useAuth();
  const src = role || copyFrom;
  const [name, setName] = useState(role ? role.name : copyFrom ? `${copyFrom.name} (copy)` : '');
  const [description, setDescription] = useState(src?.description || '');
  const [perms, setPerms] = useState<Set<string>>(new Set(src?.permissions || []));
  const groups = useMemo(() => {
    const g = new Map<string, PermissionDef[]>();
    for (const p of defs.data?.permissions || []) { if (!g.has(p.group)) g.set(p.group, []); g.get(p.group)!.push(p); }
    return [...g.entries()];
  }, [defs.data]);
  const m = useMutation({
    mutationFn: () => (role ? api.put(`/api/users/roles/${role.id}`, { name, description, permissions: [...perms] })
      : api.post('/api/users/roles', { name, description, permissions: [...perms] })),
    onSuccess: () => { notifyOk('Role saved'); qc.invalidateQueries({ queryKey: ['roles'] }); qc.invalidateQueries({ queryKey: ['users'] }); onClose(); },
  });
  const readOnly = !!role?.builtin;
  const toggle = (k: string) => setPerms((s) => { const n = new Set(s); if (n.has(k)) n.delete(k); else n.add(k); return n; });
  return (
    <Modal opened onClose={onClose} title={readOnly ? role!.name : role ? `Edit ${role.name}` : 'New role'} size="lg">
      <Stack>
        {readOnly && <Alert color="blue" variant="light">Built-in roles can’t be changed. Use “Copy to new role” to make a variant.</Alert>}
        <TextInput label="Name" required value={name} onChange={(e) => setName(e.currentTarget.value)} disabled={readOnly} />
        <Textarea label="Description" autosize value={description} onChange={(e) => setDescription(e.currentTarget.value)} disabled={readOnly} />
        <SimpleGrid cols={{ base: 1, sm: 2 }}>
          {groups.map(([group, list]) => (
            <Card withBorder key={group} p="sm">
              <Text fw={600} size="sm" mb={6}>{group}</Text>
              <Stack gap={6}>
                {list.map((p) => (
                  <Checkbox key={p.key} label={p.label} checked={perms.has(p.key)} onChange={() => toggle(p.key)}
                    disabled={readOnly || (!can(p.key) && !perms.has(p.key))}
                    description={!p.scoped ? 'applies system-wide' : undefined} />
                ))}
              </Stack>
            </Card>
          ))}
        </SimpleGrid>
        <Text size="xs" c="dimmed">Greyed-out permissions are ones you don’t hold yourself, so you can’t add them to a role.</Text>
        {m.error && <Alert color="red">{(m.error as Error).message}</Alert>}
        {!readOnly && <Group justify="flex-end"><Button variant="default" onClick={onClose}>Cancel</Button><Button onClick={() => m.mutate()} loading={m.isPending} disabled={!name.trim() || perms.size === 0}>Save role</Button></Group>}
      </Stack>
    </Modal>
  );
}

function RolesTab() {
  const qc = useQueryClient();
  const roles = useRoles();
  const defs = usePermissionDefs();
  const [modal, setModal] = useState<null | { role?: RoleRow; copyFrom?: RoleRow }>(null);
  const label = (k: string) => defs.data?.permissions.find((p) => p.key === k)?.label || k;
  const del = (r: RoleRow) => modals.openConfirmModal({
    title: `Delete role "${r.name}"?`, labels: { confirm: 'Delete', cancel: 'Cancel' }, confirmProps: { color: 'red' },
    onConfirm: () => api.del(`/api/users/roles/${r.id}`).then(() => { notifyOk('Role deleted'); qc.invalidateQueries({ queryKey: ['roles'] }); }).catch(notifyError),
  });
  if (roles.isLoading) return <Loading />;
  return (
    <>
      <Group justify="flex-end" mb="sm"><Button leftSection={<IconPlus size={16} />} onClick={() => setModal({})}>New role</Button></Group>
      <Card withBorder p={0}>
        <Table.ScrollContainer minWidth={800}>
          <Table>
            <Table.Thead><Table.Tr><Table.Th>Role</Table.Th><Table.Th>Permissions</Table.Th><Table.Th>Granted</Table.Th><Table.Th /></Table.Tr></Table.Thead>
            <Table.Tbody>
              {roles.data?.roles.map((r) => (
                <Table.Tr key={r.id}>
                  <Table.Td>
                    <Group gap={6}><Text fw={500} size="sm">{r.name}</Text>{r.builtin && <Badge size="xs" variant="light" color="gray">built-in</Badge>}</Group>
                    {r.description && <Text size="xs" c="dimmed">{r.description}</Text>}
                  </Table.Td>
                  <Table.Td maw={520}>
                    <Group gap={4}>{r.permissions.map((p) => <Badge key={p} size="xs" variant="light">{label(p)}</Badge>)}</Group>
                  </Table.Td>
                  <Table.Td>{r.grants}</Table.Td>
                  <Table.Td>
                    <Menu position="bottom-end">
                      <Menu.Target><ActionIcon variant="subtle" aria-label={`Actions for ${r.name}`}><IconDots size={16} /></ActionIcon></Menu.Target>
                      <Menu.Dropdown>
                        <Menu.Item onClick={() => setModal({ role: r })}>{r.builtin ? 'View' : 'Edit'}</Menu.Item>
                        <Menu.Item onClick={() => setModal({ copyFrom: r })}>Copy to new role</Menu.Item>
                        {!r.builtin && <Menu.Item color="red" disabled={r.grants > 0} onClick={() => del(r)}>Delete{r.grants > 0 ? ' (in use)' : ''}</Menu.Item>}
                      </Menu.Dropdown>
                    </Menu>
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </Table.ScrollContainer>
      </Card>
      {modal && <RoleModal role={modal.role} copyFrom={modal.copyFrom} onClose={() => setModal(null)} />}
    </>
  );
}

function UsersTab() {
  const { session } = useAuth();
  const qc = useQueryClient();
  useOrgUnits();
  const [modal, setModal] = useState<null | { kind: 'edit' | 'new' | 'reset'; user?: UserRow }>(null);
  const { data, isLoading, error } = useQuery({ queryKey: ['users'], queryFn: () => api.get<{ users: UserRow[] }>('/api/users') });
  const patch = (u: UserRow, body: object, msg: string) => api.patch(`/api/users/${u.id}`, body)
    .then(() => { notifyOk(msg); qc.invalidateQueries({ queryKey: ['users'] }); }).catch(notifyError);
  // a lost or replaced phone: the user sets two-step sign-in up again at their next sign-in
  const resetMfa = (u: UserRow) => modals.openConfirmModal({
    title: `Reset two-step sign-in for ${u.username}?`, labels: { confirm: 'Reset', cancel: 'Cancel' }, confirmProps: { color: 'red' },
    children: <Text size="sm">Their authenticator app and recovery codes stop working and they are signed out. Check it really is them asking.</Text>,
    onConfirm: () => api.post(`/api/users/${u.id}/reset-mfa`).then(() => { notifyOk('Two-step sign-in reset'); qc.invalidateQueries({ queryKey: ['users'] }); }).catch(notifyError),
  });

  return (
    <>
      <Group justify="flex-end" mb="sm"><Button leftSection={<IconPlus size={16} />} onClick={() => setModal({ kind: 'new' })}>New user</Button></Group>
      <ErrorAlert error={error} />
      {isLoading ? <Loading /> : (
        <Card withBorder p={0}>
          <Table.ScrollContainer minWidth={900}>
            <Table>
              <Table.Thead><Table.Tr><Table.Th>User</Table.Th><Table.Th>Access</Table.Th><Table.Th>Home unit</Table.Th><Table.Th>Last sign-in</Table.Th><Table.Th>Status</Table.Th><Table.Th /></Table.Tr></Table.Thead>
              <Table.Tbody>
                {data?.users.map((u) => {
                  const locked = u.locked_until && new Date(u.locked_until) > new Date();
                  return (
                    <Table.Tr key={u.id} c={u.active ? undefined : 'dimmed'}>
                      <Table.Td><Text size="sm" fw={500}>{u.display_name}</Text><Text size="xs" c="dimmed" className="mono">{u.username}</Text></Table.Td>
                      <Table.Td maw={360}>
                        {u.grants.length === 0 ? <Text size="xs" c="dimmed">no access</Text>
                          : <Stack gap={2}>{u.grants.map((g) => <Text key={g.id} size="xs">{g.role} · <b>{g.orgUnit}</b></Text>)}</Stack>}
                      </Table.Td>
                      <Table.Td>{u.org_unit_name}</Table.Td>
                      <Table.Td><Text size="sm">{dateTime(u.last_login_at)}</Text></Table.Td>
                      <Table.Td>
                        <Group gap={4}>
                          <Badge size="sm" color={u.active ? 'green' : 'gray'}>{u.active ? 'active' : 'disabled'}</Badge>
                          {locked && <Badge size="sm" color="red">locked</Badge>}
                          {u.totp_enabled && <Badge size="sm" color="blue" variant="light">two-step</Badge>}
                          {u.must_change_password && <Badge size="sm" color="yellow" variant="light">password change due</Badge>}
                        </Group>
                      </Table.Td>
                      <Table.Td>
                        <Menu position="bottom-end">
                          <Menu.Target><ActionIcon variant="subtle" aria-label={`Actions for ${u.username}`}><IconDots size={16} /></ActionIcon></Menu.Target>
                          <Menu.Dropdown>
                            <Menu.Item onClick={() => setModal({ kind: 'edit', user: u })}>Edit details & access</Menu.Item>
                            <Menu.Item onClick={() => setModal({ kind: 'reset', user: u })}>Reset password</Menu.Item>
                            {locked && <Menu.Item onClick={() => patch(u, { unlock: true }, 'Account unlocked')}>Unlock</Menu.Item>}
                            {u.totp_enabled && <Menu.Item onClick={() => resetMfa(u)}>Reset two-step sign-in</Menu.Item>}
                            {u.id !== session!.user.id && (u.active
                              ? <Menu.Item color="red" onClick={() => patch(u, { active: false }, 'User disabled')}>Disable</Menu.Item>
                              : <Menu.Item onClick={() => patch(u, { active: true }, 'User enabled')}>Enable</Menu.Item>)}
                          </Menu.Dropdown>
                        </Menu>
                      </Table.Td>
                    </Table.Tr>
                  );
                })}
              </Table.Tbody>
            </Table>
          </Table.ScrollContainer>
        </Card>
      )}
      {modal?.kind === 'new' && <UserModal onClose={() => setModal(null)} />}
      {modal?.kind === 'edit' && <UserModal user={modal.user} onClose={() => setModal(null)} />}
      {modal?.kind === 'reset' && <ResetModal user={modal.user!} onClose={() => setModal(null)} />}
    </>
  );
}

export function UsersPage() {
  return (
    <>
      <PageHeader title="Users & roles" description="Roles are sets of permissions. Users get access by being granted a role on an org unit; a grant covers everything below that unit. All changes are audited." />
      <Tabs defaultValue="users">
        <Tabs.List mb="md">
          <Tabs.Tab value="users">Users</Tabs.Tab>
          <Tabs.Tab value="roles">Roles</Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="users"><UsersTab /></Tabs.Panel>
        <Tabs.Panel value="roles"><RolesTab /></Tabs.Panel>
      </Tabs>
    </>
  );
}
