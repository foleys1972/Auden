import { ActionIcon, Button, Card, Group, Menu, Stack, Text } from '@mantine/core';
import { IconDots, IconTool } from '@tabler/icons-react';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';

/** A source server on the left. Maintenance of a PBX, SBC or CUCM node is done on that system. */
export interface GraphServer {
  id: number;
  name: string;
}

/** A recording source. Calls enter through the shared routers. */
export interface GraphSource {
  id: number;
  name: string;
  typeLabel: string;
  /** Where this source is put in maintenance. It is not done from this app. */
  note: string;
  servers: GraphServer[];
  /** Recording group the calls are recorded on. Null when there is nowhere to record them. */
  groupId: number | null;
  health: 'ok' | 'reduced' | 'down';
  /** The turret opens its control session on the loggers. The line skips the routers. */
  direct?: boolean;
}

export interface GraphRouter {
  id: number;
  name: string;
  mode: string;
  online: boolean;
  placed: number;
  /** 'shared' serves integrations without routers of their own; 'dedicated' only those listed */
  allocation?: 'shared' | 'dedicated';
  integrations?: string[];
  /** sources this router takes calls from */
  sourceIds?: number[];
}

export interface GraphLogger {
  id: number;
  name: string;
  mode: string;
  online: boolean;
  calls: number;
}

/** One logger pool. Several sources can share a pool. A pool with no source is drawn beside the others, with no line in. */
export interface GraphLane {
  key: string;
  title: string;
  subtitle: string;
  health: 'ok' | 'reduced' | 'down' | 'idle';
  rows: GraphLogger[];
  sourceIds: number[];
  connected: boolean;
}

const STROKE: Record<GraphSource['health'] | 'idle', string> = {
  ok: 'var(--mantine-color-teal-6)',
  reduced: 'var(--mantine-color-orange-6)',
  down: 'var(--mantine-color-red-6)',
  idle: 'var(--mantine-color-gray-5)',
};

function dotColor(mode: string, online: boolean) {
  if (!online && mode !== 'maintenance') return 'var(--mantine-color-red-6)';
  if (mode === 'active') return 'var(--mantine-color-teal-6)';
  if (mode === 'draining') return 'var(--mantine-color-orange-6)';
  return 'var(--mantine-color-gray-5)';
}

function curve(x1: number, y1: number, x2: number, y2: number) {
  const c = (x2 - x1) / 2;
  return `M ${x1} ${y1} C ${x1 + c} ${y1}, ${x2 - c} ${y2}, ${x2} ${y2}`;
}

function spread(mid: number, count: number) {
  if (count <= 1) return [mid];
  const step = 16;
  const start = mid - (step * (count - 1)) / 2;
  return Array.from({ length: count }, (_, i) => start + i * step);
}

interface Actions {
  onRecorderMode: (id: number, to: 'draining' | 'active') => void;
  onScheduleRecorder: (id: number, name: string) => void;
}

/** Drain or return a router or logger, and schedule its maintenance window. Same actions as the lists below. */
function RecorderActions({ mode, name, onMode, onSchedule }: { mode: string; name: string; onMode: () => void; onSchedule: () => void }) {
  return (
    <Group gap={4} wrap="nowrap">
      {mode === 'active'
        ? <Button size="xs" variant="light" color="orange" leftSection={<IconTool size={14} />} onClick={onMode}>Drain</Button>
        : <Button size="xs" variant="light" color="green" onClick={onMode}>Return to service</Button>}
      <Menu position="bottom-end">
        <Menu.Target><ActionIcon variant="subtle" aria-label={`Schedule maintenance for ${name}`}><IconDots size={16} /></ActionIcon></Menu.Target>
        <Menu.Dropdown><Menu.Item onClick={onSchedule}>Schedule maintenance window…</Menu.Item></Menu.Dropdown>
      </Menu>
    </Group>
  );
}

interface Link { key: string; d: string; color: string; dashed: boolean; sourceId: number; laneKey: string | null }

/**
 * Sources on the left, one router column in the middle, each recording group's loggers on the right.
 * Every source line enters that same router column. Drain and maintenance windows are on routers and loggers.
 */
export function TopologyGraph({ sources, routers, lanes, onRecorderMode, onScheduleRecorder }: {
  sources: GraphSource[]; routers: GraphRouter[]; lanes: GraphLane[];
} & Actions) {
  const rootRef = useRef<HTMLDivElement>(null);
  const routerRef = useRef<HTMLDivElement>(null);
  const sourceRefs = useRef(new Map<number, HTMLDivElement>());
  const laneRefs = useRef(new Map<string, HTMLDivElement>());
  const [links, setLinks] = useState<Link[]>([]);
  const [hover, setHover] = useState<null | { kind: 'source'; id: number } | { kind: 'lane'; key: string }>(null);

  const measure = useCallback(() => {
    const root = rootRef.current;
    const hubEl = routerRef.current;
    if (!root || !hubEl) return;
    const base = root.getBoundingClientRect();
    const rel = (el: HTMLElement) => {
      const r = el.getBoundingClientRect();
      return { right: r.right - base.left, left: r.left - base.left, cy: r.top - base.top + r.height / 2 };
    };
    const hub = rel(hubEl);
    const inSlots = spread(hub.cy, Math.max(sources.length, 1));
    const connected = lanes.filter((l) => l.connected);
    const next: Link[] = [];
    sources.forEach((s, i) => {
      const el = sourceRefs.current.get(s.id);
      if (!el) return;
      const b = rel(el);
      const lane = s.groupId == null ? null : lanes.find((l) => l.connected && l.sourceIds.includes(s.id)) ?? null;
      if (s.direct && lane) {
        const laneEl = laneRefs.current.get(lane.key);
        if (!laneEl) return;
        const lb = rel(laneEl);
        next.push({
          key: `in-${s.id}`, sourceId: s.id, laneKey: lane.key, color: STROKE[s.health], dashed: false,
          d: curve(b.right, b.cy, lb.left - 2, lb.cy),
        });
        return;
      }
      next.push({
        key: `in-${s.id}`, sourceId: s.id, laneKey: lane?.key ?? null, color: STROKE[s.health], dashed: s.groupId == null,
        d: curve(b.right, b.cy, hub.left - 2, inSlots[i] ?? hub.cy),
      });
    });
    const viaHub = connected.filter((l) => sources.filter((s) => l.sourceIds.includes(s.id)).some((s) => !s.direct));
    const outSlots = spread(hub.cy, Math.max(viaHub.length, 1));
    viaHub.forEach((l, slot) => {
      const el = laneRefs.current.get(l.key);
      if (!el) return;
      const b = rel(el);
      next.push({
        key: `out-${l.key}`, sourceId: -1, laneKey: l.key, color: STROKE[l.health], dashed: false,
        d: curve(hub.right + 2, outSlots[slot] ?? hub.cy, b.left - 2, b.cy),
      });
    });
    setLinks(next);
  }, [sources, lanes]);

  useLayoutEffect(() => {
    measure();
    const ro = new ResizeObserver(() => measure());
    if (rootRef.current) ro.observe(rootRef.current);
    return () => ro.disconnect();
  }, [measure]);

  if (sources.length === 0 && lanes.length === 0) return null;

  const laneOf = (sourceId: number) => lanes.find((l) => l.connected && l.sourceIds.includes(sourceId))?.key ?? null;
  const hoverLane = hover?.kind === 'lane' ? hover.key : hover ? laneOf(hover.id) : null;
  const hoverSources = hover?.kind === 'lane' ? (lanes.find((l) => l.key === hover.key)?.sourceIds ?? []) : hover ? [hover.id] : [];
  const hotIn = (sourceId: number) => !hover || hoverSources.includes(sourceId);
  const hotOut = (laneKey: string | null) => !hover || (laneKey != null && hoverLane === laneKey);

  const names = routers.map((r) => r.name).join(', ') || 'none';
  const desc = [
    `Sources send their calls through the routers (${names}). A shared router takes every source; a dedicated router only the integrations allocated to it. IPTrade audio is then sent straight to the logger the router picked.`,
    'Each recording group keeps its own loggers. Drain and maintenance windows are on the routers and loggers. A PBX, SBC, CUCM node or turret is maintained on that system.',
    ...sources.map((s) => {
      const lane = lanes.find((l) => l.sourceIds.includes(s.id));
      const loggers = lane?.rows.map((r) => r.name).join(', ') || 'no loggers';
      return s.groupId == null
        ? `${s.name} (${s.typeLabel}) is not in a recording group, so ${s.direct ? 'no logger is listening for it' : 'the routers have nowhere to place its calls'}.`
        : `${s.name} (${s.typeLabel}) is recorded by ${lane?.title ?? 'its group'}: ${loggers}.`;
    }),
  ].join(' ');

  return (
    <Stack gap={6} mb="md">
      <Text size="sm" c="dimmed">Each recording group has its own loggers. SIPREC, Cisco and IPTrade sources send their calls through the routers: shared ones, or those dedicated to them. Hover a source to see its routers. IPTrade audio goes straight to the logger the router picked. Drain a router or logger, or schedule its maintenance window, from the diagram.</Text>
      <div ref={rootRef} className="topo-graph">
        <svg className="topo-graph-lines" aria-hidden="true">
          <defs>
            <marker id="topology-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto">
              <path d="M 0 0 L 10 5 L 0 10 z" fill="context-stroke" />
            </marker>
          </defs>
          {links.map((l) => {
            const hot = l.key.startsWith('in-') ? hotIn(l.sourceId) : hotOut(l.laneKey);
            return (
              <path key={l.key} d={l.d} fill="none" stroke={l.color} strokeWidth={hot ? 2 : 1.25}
                strokeDasharray={l.dashed ? '5 4' : undefined} markerEnd="url(#topology-arrow)" opacity={hot ? 1 : 0.16} />
            );
          })}
        </svg>
        <div className="topo-col">
          <Text size="xs" fw={600} c="dimmed">Sources</Text>
          {sources.map((s) => (
            <Card key={s.id} withBorder padding="sm" radius="md" className="topo-card"
              style={{ borderColor: STROKE[s.health], opacity: hotIn(s.id) ? 1 : 0.45 }}
              ref={(el) => { if (el) sourceRefs.current.set(s.id, el); else sourceRefs.current.delete(s.id); }}
              onMouseEnter={() => setHover({ kind: 'source', id: s.id })} onMouseLeave={() => setHover(null)}>
              <Text size="sm" fw={600}>{s.name}</Text>
              <Text size="xs" c="dimmed" mb={6}>{s.typeLabel}</Text>
              <Text size="xs" c="dimmed" mb={6}>{s.note}</Text>
              <Stack gap={6}>
                {s.servers.length === 0 && <Text size="sm" c="dimmed">No servers</Text>}
                {s.servers.map((srv) => (
                  <Text key={srv.id} size="sm" truncate="end">{srv.name}</Text>
                ))}
                {s.groupId == null && <Text size="xs" c="red">No recording group</Text>}
              </Stack>
            </Card>
          ))}
        </div>
        <div className="topo-col topo-col-mid">
          <Text size="xs" fw={600} c="dimmed">Routers</Text>
          <Card withBorder padding="sm" radius="md" ref={routerRef} className="topo-card topo-routers">
            <Text size="sm" fw={600}>{routers.some((r) => r.allocation === 'dedicated') ? 'Shared and dedicated' : 'Shared by every source'}</Text>
            <Text size="xs" c="dimmed" mb={6}>{routers.length ? `${routers.filter((r) => r.mode === 'active' && r.online).length} of ${routers.length} in service` : 'Register a router'}</Text>
            <Stack gap={6}>
              {routers.length === 0 && <Text size="sm" c="red">No routers registered</Text>}
              {routers.map((r) => (
                <Group key={r.id} justify="space-between" wrap="wrap" gap="xs"
                  style={{ opacity: hover && hover.kind === 'source' && r.sourceIds && !r.sourceIds.includes(hover.id) ? 0.35 : 1 }}>
                  <Stack gap={0} style={{ minWidth: 0 }}>
                    <Group gap={6} wrap="nowrap" style={{ minWidth: 0 }}>
                      <span className="topo-dot" style={{ background: dotColor(r.mode, r.online) }} />
                      <Text size="sm" truncate="end">{r.placed > 0 ? `${r.name} · ${r.placed}` : r.name}</Text>
                    </Group>
                    {r.allocation && <Text size="xs" c="dimmed" truncate="end" pl={14}>{r.allocation === 'dedicated' ? `only ${(r.integrations || []).join(', ')}` : 'shared'}</Text>}
                  </Stack>
                  <RecorderActions mode={r.mode} name={r.name} onMode={() => onRecorderMode(r.id, r.mode === 'active' ? 'draining' : 'active')} onSchedule={() => onScheduleRecorder(r.id, r.name)} />
                </Group>
              ))}
            </Stack>
          </Card>
        </div>
        <div className="topo-col">
          <Text size="xs" fw={600} c="dimmed">Loggers, per recording group</Text>
          {lanes.map((l) => (
            <Card key={l.key} withBorder padding="sm" radius="md" className="topo-card"
              style={{ borderColor: STROKE[l.health], borderStyle: l.connected ? 'solid' : 'dashed', opacity: (!l.connected && !hover) || hotOut(l.connected ? l.key : null) ? 1 : 0.45 }}
              ref={(el) => { if (el) laneRefs.current.set(l.key, el); else laneRefs.current.delete(l.key); }}
              onMouseEnter={() => l.connected && setHover({ kind: 'lane', key: l.key })} onMouseLeave={() => setHover(null)}>
              <Text size="sm" fw={600}>{l.title}</Text>
              <Text size="xs" c={l.connected ? 'dimmed' : 'red'} mb={6}>{l.subtitle}</Text>
              <Stack gap={6}>
                {l.rows.length === 0 && <Text size="sm" c="red">No loggers</Text>}
                {l.rows.map((row) => (
                  <Group key={row.id} justify="space-between" wrap="wrap" gap="xs">
                    <Group gap={6} wrap="nowrap" style={{ minWidth: 0 }}>
                      <span className="topo-dot" style={{ background: dotColor(row.mode, row.online) }} />
                      <Text size="sm" truncate="end">{row.calls > 0 ? `${row.name} · ${row.calls}` : row.name}</Text>
                    </Group>
                    <RecorderActions mode={row.mode} name={row.name} onMode={() => onRecorderMode(row.id, row.mode === 'active' ? 'draining' : 'active')} onSchedule={() => onScheduleRecorder(row.id, row.name)} />
                  </Group>
                ))}
              </Stack>
            </Card>
          ))}
        </div>
      </div>
      <Text size="xs" c="dimmed" style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden' }}>{desc}</Text>
      <Group gap="lg">
        <Legend color={STROKE.ok} label="Recording" />
        <Legend color={STROKE.reduced} label="Reduced" />
        <Legend color={STROKE.down} label="Not recording" />
        <Text size="xs" c="dimmed">A dashed line is a source the routers cannot place. A dashed box is a logger pool they do not use.</Text>
      </Group>
    </Stack>
  );
}

function Legend({ color, label }: { color: string; label: string }) {
  return (
    <Group gap={6} wrap="nowrap">
      <svg width={22} height={8} aria-hidden="true"><line x1="0" y1="4" x2="16" y2="4" stroke={color} strokeWidth="2" /><path d="M12 1 L18 4 L12 7 Z" fill={color} /></svg>
      <Text size="xs" c="dimmed">{label}</Text>
    </Group>
  );
}
