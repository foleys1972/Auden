import { AppShell, Avatar, Badge, Burger, Button, Group, Menu, NavLink, Text, Title, Tooltip, UnstyledButton, useComputedColorScheme, useMantineColorScheme, ScrollArea } from '@mantine/core';
import { useQuery } from '@tanstack/react-query';
import { useDisclosure } from '@mantine/hooks';
import {
  IconAlertTriangle, IconArchive, IconBroadcast, IconBuildingSkyscraper, IconClock, IconFileExport, IconGavel, IconGauge, IconKey, IconMicrophone, IconShieldLock, IconListDetails,
  IconChecklist, IconExternalLink, IconHeartbeat, IconHierarchy2, IconLogout, IconMoon, IconPlug, IconSearch, IconSettings, IconSun, IconUserCheck, IconUsers,
} from '@tabler/icons-react';
import { zoneLabel } from '../format';
import { Link, useLocation } from 'react-router-dom';
import { useEffect, type ReactNode } from 'react';
import { useAuth } from '../auth';
import { api } from '../api';

type NavItem = { to: string; label: string; icon: typeof IconGauge; perm: string | string[] | null };
/** The menu, in groups by what people come to do. A group with nothing the user may open is not shown. */
const NAV: { group: string | null; items: NavItem[] }[] = [
  { group: null, items: [
    { to: '/', label: 'Dashboard', icon: IconGauge, perm: null },
  ] },
  { group: 'Review', items: [
    { to: '/recordings', label: 'Search & replay', icon: IconSearch, perm: 'recordings.search' },
    { to: '/live', label: 'Live view', icon: IconBroadcast, perm: 'recordings.live' },
    { to: '/transcription', label: 'Transcription', icon: IconMicrophone, perm: ['recordings.search', 'monitoring.view'] },
  ] },
  { group: 'Compliance', items: [
    { to: '/holds', label: 'Legal holds', icon: IconGavel, perm: 'holds.view' },
    { to: '/exports', label: 'Exports', icon: IconFileExport, perm: ['exports.view', 'exports.create', 'exports.approve'] },
    { to: '/archive', label: 'Archive & retention', icon: IconArchive, perm: 'archive.view' },
    { to: '/completeness', label: 'Completeness', icon: IconChecklist, perm: 'archive.view' },
    { to: '/reports/last-recorded', label: 'Last recorded', icon: IconUserCheck, perm: 'recordings.search' },
    { to: '/audit', label: 'Audit log', icon: IconListDetails, perm: 'audit.view' },
  ] },
  { group: 'Operations', items: [
    { to: '/health', label: 'Estate health', icon: IconHeartbeat, perm: 'monitoring.view' },
    { to: '/topology', label: 'Topology & maintenance', icon: IconHierarchy2, perm: 'integrations.manage' },
    { to: '/integrations', label: 'Integrations', icon: IconPlug, perm: 'integrations.manage' },
  ] },
  { group: 'Administration', items: [
    { to: '/organisation', label: 'Organisation', icon: IconBuildingSkyscraper, perm: 'org.view' },
    { to: '/users', label: 'Users & roles', icon: IconUsers, perm: 'users.manage' },
    { to: '/settings', label: 'Settings', icon: IconSettings, perm: 'settings.view' },
  ] },
];

/** Open alerts across the estate, in the top bar on every page. */
function AlertIndicator() {
  const { data } = useQuery({
    queryKey: ['monitoring', 'summary'], refetchInterval: 30000,
    queryFn: () => api.get<{ critical: number; warning: number; unacknowledged: number }>('/api/monitoring/summary'),
  });
  if (!data || (!data.critical && !data.warning)) return null;
  const color = data.critical ? 'red' : 'orange';
  const label = `${data.critical} critical, ${data.warning} warning alert(s) not yet acknowledged`;
  return (
    <Tooltip label={label}>
      <UnstyledButton component={Link} to="/health" p={6} aria-label={label}>
        <Badge color={color} variant="filled" leftSection={<IconAlertTriangle size={12} />}>{data.critical + data.warning}</Badge>
      </UnstyledButton>
    </Tooltip>
  );
}

export function AppLayout({ children }: { children: ReactNode }) {
  const { session, can, logout, timeMode, setTimeMode } = useAuth();
  const [opened, { toggle, close }] = useDisclosure();
  const { toggleColorScheme } = useMantineColorScheme();
  const colorScheme = useComputedColorScheme('light');
  const oversightUrl = session!.site.oversightUrl;
  // the theme travels with the link, so Oversight opens light or dark to match
  const oversightHref = (() => {
    if (!oversightUrl) return null;
    try { const u = new URL(oversightUrl); u.searchParams.set('theme', colorScheme); return u.toString(); } catch { return null; }
  })();
  const loc = useLocation();
  const user = session!.user;
  const site = session!.site.name;
  const showSite = site && site !== 'Auden Capture' && site !== 'Voice Recorder';
  useEffect(() => { document.title = showSite ? `Auden Capture · ${site}` : 'Auden Capture'; }, [showSite, site]);
  const active = (to: string) => (to === '/' ? loc.pathname === '/' : loc.pathname.startsWith(to));

  return (
    <AppShell header={{ height: 56 }} navbar={{ width: 230, breakpoint: 'sm', collapsed: { mobile: !opened } }} padding="md">
      <a href="#main" className="skip-link">Skip to main content</a>
      <AppShell.Header>
        <Group h="100%" px="md" justify="space-between" wrap="nowrap">
          <Group gap="sm" wrap="nowrap">
            <Burger opened={opened} onClick={toggle} hiddenFrom="sm" size="sm" aria-label="Toggle navigation" />
            <img src="/auden-icon.svg" alt="" width={28} height={28} />
            <Title order={4}>Auden Capture</Title>
            {showSite && <Text size="sm" c="dimmed">{site}</Text>}
          </Group>
          <Group gap="xs" wrap="nowrap">
            {oversightHref && (
              <Tooltip label="Open Auden Oversight (transcripts, surveillance and review) in a new tab">
                <Button component="a" href={oversightHref} target="_blank" rel="noopener" size="compact-sm" variant="subtle" color="gray"
                  leftSection={<img src="/auden-icon.svg" alt="" width={16} height={16} />} rightSection={<IconExternalLink size={14} />}>
                  Oversight
                </Button>
              </Tooltip>
            )}
            {can('monitoring.view') && <AlertIndicator />}
            <UnstyledButton onClick={() => setTimeMode(timeMode === 'utc' ? 'site' : 'utc')} p={6}
              aria-label={`Times shown in ${timeMode === 'utc' ? 'UTC' : session!.site.timezone}. Switch to ${timeMode === 'utc' ? session!.site.timezone : 'UTC'}`}>
              <Group gap={4} wrap="nowrap">
                <IconClock size={16} />
                <Text size="xs" fw={500}>{timeMode === 'utc' ? 'UTC' : zoneLabel()}</Text>
              </Group>
            </UnstyledButton>
            <UnstyledButton onClick={() => toggleColorScheme()} aria-label="Toggle colour scheme" p={6}>
              {colorScheme === 'dark' ? <IconSun size={18} /> : <IconMoon size={18} />}
            </UnstyledButton>
            <Menu position="bottom-end" width={240}>
              <Menu.Target>
                <UnstyledButton>
                  <Group gap={8} wrap="nowrap">
                    <Avatar size={30} radius="xl" color="indigo">{user.displayName.slice(0, 1)}</Avatar>
                    <div style={{ lineHeight: 1.1 }}>
                      <Text size="sm" fw={500} visibleFrom="xs">{user.displayName}</Text>
                      <Text size="xs" c="dimmed" visibleFrom="xs">{session!.grants.length === 1 ? session!.grants[0].role : `${session!.grants.length} access grants`}</Text>
                    </div>
                  </Group>
                </UnstyledButton>
              </Menu.Target>
              <Menu.Dropdown>
                <Menu.Label>Your access</Menu.Label>
                {session!.grants.length === 0 && <Menu.Item disabled>No access granted — ask an administrator</Menu.Item>}
                {session!.grants.map((g) => <Menu.Item key={`${g.role}-${g.orgUnit}`} disabled>{g.role} · {g.orgUnit}</Menu.Item>)}
                <Menu.Divider />
                <Menu.Item component={Link} to="/account/password" leftSection={<IconKey size={16} />}>Change password</Menu.Item>
                <Menu.Item component={Link} to="/account/security" leftSection={<IconShieldLock size={16} />}>Two-step sign-in{session!.user.mfaEnabled ? '' : ' (off)'}</Menu.Item>
                <Menu.Item onClick={() => logout()} leftSection={<IconLogout size={16} />} color="red">Sign out</Menu.Item>
              </Menu.Dropdown>
            </Menu>
          </Group>
        </Group>
      </AppShell.Header>
      <AppShell.Navbar p="xs">
        <AppShell.Section grow component={ScrollArea}>
          {NAV.map((g) => ({ ...g, items: g.items.filter((n) => !n.perm || (Array.isArray(n.perm) ? n.perm.some(can) : can(n.perm))) }))
            .filter((g) => g.items.length > 0).map((g) => (
              <div key={g.group || 'home'} role="group" aria-label={g.group || 'Home'}>
                {g.group && <Text size="xs" fw={700} tt="uppercase" c="dimmed" px="sm" mt="md" mb={4} style={{ letterSpacing: '0.05em' }}>{g.group}</Text>}
                {g.items.map((n) => (
                  <NavLink key={n.to} component={Link} to={n.to} label={n.label} active={active(n.to)}
                    leftSection={<n.icon size={18} stroke={1.6} />} onClick={close} />
                ))}
              </div>
            ))}
        </AppShell.Section>
        <AppShell.Section>
          <Text size="xs" c="dimmed" ta="center">{user.orgPath.join(' › ')}</Text>
        </AppShell.Section>
      </AppShell.Navbar>
      <AppShell.Main id="main" tabIndex={-1}>{children}</AppShell.Main>
    </AppShell>
  );
}
