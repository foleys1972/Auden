import {
  ActionIcon, Anchor, Badge, Button, Card, Checkbox, Chip, Collapse, Group, Menu, NumberInput, Pagination, Pill, SegmentedControl, Select, SimpleGrid, Stack, Table, Text, TextInput, Tooltip, VisuallyHidden,
} from '@mantine/core';
import { DatePickerInput } from '@mantine/dates';
import { useDisclosure } from '@mantine/hooks';
import { IconAdjustments, IconChecks, IconColumns, IconDownload, IconRefresh, IconFileExport, IconGavel, IconLock, IconMessages, IconPlayerPlay, IconSearch, IconShieldCheck, IconShieldX, IconVolume, IconX } from '@tabler/icons-react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import dayjs from 'dayjs';
import { api, qs } from '../api';
import { useAuth } from '../auth';
import type { Line, RecordingRow, Trader } from '../types';
import { ErrorAlert, LineTypeBadge, Loading, OrgUnitSelect, PageHeader, options, traderOptions, useOrgUnits } from '../components/common';
import { ExportModal, HoldModal } from '../components/ActionModals';
import { PlaybackPanel } from '../components/PlaybackPanel';
import { SavedSearches } from '../components/SavedSearches';
import { CHANNEL_LABEL, date, dateTime, dateTimeIn, recordedTime, utcTime, duration, LINE_TYPE_LABEL, MEDIA_LABEL, QUALITY_FILTER, QUALITY_LABEL, SPEECH_LABEL } from '../format';
import { saveReviewList } from '../reviewList';

const FILTER_KEYS = ['q', 'qIn', 'last', 'from', 'to', 'orgUnitId', 'traderId', 'lineId', 'lineName', 'lineType', 'direction', 'counterparty', 'callRef', 'cli', 'dialled', 'minDurationSec', 'onHold', 'reviewed', 'status', 'metadataStatus', 'recorderId', 'integrationId', 'mediaType', 'quality', 'speech', 'cfKey', 'cfValue', 'btUser', 'btTurret', 'btCallId', 'btSlot', 'btCallType', 'btDevice', 'btTalkState', 'btIntercom', 'sort', 'page'] as const;
/** page, sort and a custom-field value on its own do not count as a search. */
const QUERY_KEYS = FILTER_KEYS.filter((k) => k !== 'sort' && k !== 'page' && k !== 'cfValue');
type Filters = Record<(typeof FILTER_KEYS)[number], string>;
const TEXT_FILTERS = ['counterparty', 'callRef', 'cli', 'dialled', 'lineName', 'minDurationSec', 'btUser', 'btTurret', 'btCallId', 'btSlot', 'btIntercom'] as const;
const textOf = (f: Record<string, string>) => Object.fromEntries(TEXT_FILTERS.map((k) => [k, f[k]])) as Record<(typeof TEXT_FILTERS)[number], string>;
/** BT IPTrade turret fields (decoded as the console stores them) */
const BT_CALL_TYPES = ['DDI', 'Private wire', 'Intercom', 'Net broadcast'];
const BT_DEVICES = ['Handset 1', 'Handset 2', 'Headset', 'Microphone 1', 'Microphone 2', 'Loudspeaker 1', 'Loudspeaker 2', 'No device'];
const BT_TALK = ['Idle', 'Public', 'Exclusive'];
const BT_KEYS = ['btUser', 'btTurret', 'btCallId', 'btSlot', 'btCallType', 'btDevice', 'btTalkState', 'btIntercom'] as const;
/** Quick "last N" windows, measured back from the moment the search runs (so Refresh moves the window forward). */
const LAST: { value: string; label: string; ms: number }[] = [
  { value: '5m', label: '5 min', ms: 5 * 60_000 },
  { value: '10m', label: '10 min', ms: 10 * 60_000 },
  { value: '30m', label: '30 min', ms: 30 * 60_000 },
  { value: '1h', label: '1 hour', ms: 3_600_000 },
  { value: '2h', label: '2 hours', ms: 2 * 3_600_000 },
  { value: '4h', label: '4 hours', ms: 4 * 3_600_000 },
  { value: '24h', label: '24 hours', ms: 24 * 3_600_000 },
];
const lastOf = (v: string) => LAST.find((l) => l.value === v);
const ADVANCED = ['orgUnitId', 'traderId', 'lineId', 'lineName', 'lineType', 'direction', 'counterparty', 'callRef', 'cli', 'dialled', 'minDurationSec', 'onHold', 'reviewed', 'status', 'metadataStatus', 'recorderId', 'integrationId', 'mediaType', 'quality', 'speech', 'cfKey', 'cfValue', 'btUser', 'btTurret', 'btCallId', 'btSlot', 'btCallType', 'btDevice', 'btTalkState', 'btIntercom'];

/**
 * Result columns, in display order. Start (the link to the recording) always shows; the user adds or removes the rest
 * from the Columns menu, kept in this browser. Router and Logger are mainly for operations staff, so off by default.
 */
const COLUMNS = [
  { key: 'duration', label: 'Duration' },
  { key: 'trader', label: 'Trader' },
  { key: 'line', label: 'Line name' },
  { key: 'cli', label: 'CLI' },
  { key: 'dialled', label: 'Number dialled' },
  { key: 'counterparty', label: 'Counterparty' },
  { key: 'direction', label: 'Direction' },
  { key: 'channel', label: 'Channel' },
  { key: 'source', label: 'Source' },
  { key: 'callRef', label: 'Call reference' },
  { key: 'org', label: 'Org unit' },
  { key: 'router', label: 'Router' },
  { key: 'logger', label: 'Logger' },
  { key: 'retention', label: 'Retained until' },
  { key: 'status', label: 'Status' },
] as const;
type ColumnKey = (typeof COLUMNS)[number]['key'] | 'allClocks';
const COLUMN_KEY = 'rc-search-columns-v2';
const DEFAULT_COLUMNS: ColumnKey[] = ['duration', 'trader', 'line', 'cli', 'dialled', 'counterparty', 'org', 'status'];
function loadColumns(): Set<ColumnKey> {
  try { const v = JSON.parse(localStorage.getItem(COLUMN_KEY) || 'null'); if (Array.isArray(v)) return new Set(v); } catch { /* ignore */ }
  return new Set(DEFAULT_COLUMNS);
}
const saveColumns = (c: Set<ColumnKey>) => { try { localStorage.setItem(COLUMN_KEY, JSON.stringify([...c])); } catch { /* ignore */ } };

/** A titled group of filters in the Filters panel. */
function FilterSection({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <>
      <Text size="xs" fw={700} tt="uppercase" c="dimmed" mt="md" mb={6} style={{ letterSpacing: '0.04em' }}>{title}</Text>
      <SimpleGrid cols={{ base: 1, sm: 2, md: 3, lg: 6 }} spacing="sm" verticalSpacing="xs">{children}</SimpleGrid>
    </>
  );
}

/** Renders ts_headline output ([[term]]) with <mark> without using innerHTML. */
function Snippet({ text, source }: { text: string; source?: 'transcript' | 'chat' }) {
  const parts = text.split(/(\[\[.*?\]\])/g);
  return (
    <Text size="xs" c="dimmed" className="snippet" lineClamp={2}>
      <Text span size="xs" fw={600} mr={6}>{source === 'chat' ? 'Chat:' : 'Transcript:'}</Text>
      {parts.map((p, i) => (p.startsWith('[[') ? <mark key={i}>{p.slice(2, -2)}</mark> : <span key={i}>{p}</span>))}
    </Text>
  );
}

export function SearchPage() {
  const { can, session } = useAuth();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const filters = Object.fromEntries(FILTER_KEYS.map((k) => [k, params.get(k) || ''])) as Filters;
  const hasFilter = QUERY_KEYS.some((k) => filters[k].trim() !== '');
  const [q, setQ] = useState(filters.q);
  const [text, setText] = useState(textOf(filters));
  const [advanced, { toggle }] = useDisclosure(false);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [exportOpen, setExportOpen] = useState(false);
  const [holdOpen, setHoldOpen] = useState(false);
  const [cols, setCols] = useState(loadColumns);
  const toggleCol = (k: ColumnKey) => setCols((c) => { const n = new Set(c); if (n.has(k)) n.delete(k); else n.add(k); saveColumns(n); return n; });
  const resetCols = () => { const n = new Set(DEFAULT_COLUMNS); saveColumns(n); setCols(n); };
  const show = (k: ColumnKey) => cols.has(k);
  const visible = COLUMNS.filter((c) => show(c.key));
  const colCount = 3 + visible.length;

  // keep the text boxes in step when filters change from chips / back button
  useEffect(() => {
    setQ(filters.q);
    setText(textOf(filters));
  }, [filters.q, ...TEXT_FILTERS.map((k) => filters[k])]); // eslint-disable-line react-hooks/exhaustive-deps

  const set = (patch: Partial<Record<string, string | null>>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) { if (v) next.set(k, v); else next.delete(k); }
    if (!('page' in patch) && !('play' in patch)) next.delete('page'); // "play" is a view setting, not a filter
    setParams(next, { replace: true });
  };
  const applyAll = () => set({ q: q.trim() || null, ...Object.fromEntries(TEXT_FILTERS.map((k) => [k, text[k].trim() || null])) });

  const traders = useQuery({ queryKey: ['traders'], queryFn: () => api.get<{ traders: Trader[] }>('/api/org/traders') });
  const lines = useQuery({ queryKey: ['lines'], queryFn: () => api.get<{ lines: Line[] }>('/api/org/lines') });
  const units = useOrgUnits();
  const sources = useQuery({ queryKey: ['recording-sources'], queryFn: () => api.get<{ recorders: { id: number; name: string }[]; integrations: { id: number; name: string }[]; customFields?: { key: string; label: string }[]; bt?: boolean }>('/api/recordings/sources') });
  const { data, isFetching, error, refetch, dataUpdatedAt } = useQuery({
    queryKey: ['recordings', filters],
    queryFn: async () => {
      // a "last N" window becomes a from-date computed now, every time the search runs (including Refresh)
      const { last, ...rest } = filters;
      const win = lastOf(last);
      const now = new Date().toISOString();
      const query = win ? { ...rest, from: new Date(Date.now() - win.ms).toISOString(), to: '' } : rest;
      const out = await api.get<{ total: number; page: number; pageSize: number; rows: RecordingRow[] }>(`/api/recordings${qs({ ...query, pageSize: 50 })}`);
      // the same query with its end fixed at now, so paging on from a recording page sees the same result set
      const { page: _page, ...fixed } = query;
      return { ...out, query: qs({ ...fixed, to: fixed.to || now }).slice(1) };
    },
    placeholderData: keepPreviousData,
    enabled: hasFilter,
  });
  const rows = data?.rows || [];

  // docked replay: the selected call plays below the results (kept in the URL so Back and shared links work)
  // play=first / play=last: moved to the next / previous result page from the player; resolved once that page loads
  const playParam = params.get('play');
  const playId = Number(playParam) || null;
  const playPos = playId ? rows.findIndex((r) => r.id === playId) : -1;
  const play = useCallback((id: number | null) => set({ play: id ? String(id) : null }), [params]); // eslint-disable-line react-hooks/exhaustive-deps
  const playable = (r: RecordingRow) => r.media_type !== 'chat';
  useEffect(() => {
    if (!data || isFetching || (playParam !== 'first' && playParam !== 'last')) return;
    const list = data.rows.filter(playable);
    const r = playParam === 'first' ? list[0] : list[list.length - 1];
    set({ play: r ? String(r.id) : null, page: String(data.page) });
  }, [playParam, data, isFetching]); // eslint-disable-line react-hooks/exhaustive-deps
  const prevRow = playPos > 0 ? rows.slice(0, playPos).reverse().find(playable) || null : null;
  const nextRow = playPos >= 0 ? rows.slice(playPos + 1).find(playable) || null : null;
  const pageNo = data?.page || 1;
  const pages = data ? Math.ceil(data.total / data.pageSize) : 1;
  const onPrev = useMemo(() => (prevRow ? () => play(prevRow.id) : playPos >= 0 && pageNo > 1 ? () => set({ page: String(pageNo - 1), play: 'last' }) : null), [prevRow, play, playPos, pageNo]); // eslint-disable-line react-hooks/exhaustive-deps
  const onNext = useMemo(() => (nextRow ? () => play(nextRow.id) : playPos >= 0 && pageNo < pages ? () => set({ page: String(pageNo + 1), play: 'first' }) : null), [nextRow, play, playPos, pageNo, pages]); // eslint-disable-line react-hooks/exhaustive-deps
  const onClosePlayer = useCallback(() => play(null), [play]);

  // remember this result page so a recording can offer Back to results and Previous/Next
  useEffect(() => {
    if (hasFilter && data) saveReviewList({ params: params.toString(), query: data.query, ids: data.rows.map((r) => r.id), page: data.page, pageSize: data.pageSize, total: data.total });
  }, [hasFilter, data, params]);

  const chips = useMemo(() => {
    const name = (list: { id: number }[] | undefined, id: string, label: (x: any) => string) => {
      const x = list?.find((i) => String(i.id) === id);
      return x ? label(x) : `#${id}`;
    };
    const c: { key: string; label: string; clear: Record<string, null> }[] = [];
    if (filters.q) c.push({ key: 'q', label: `${filters.qIn === 'content' ? 'Said or written' : 'Text'}: “${filters.q}”`, clear: { q: null, qIn: null } });
    if (filters.last) c.push({ key: 'last', label: `Last ${lastOf(filters.last)?.label || filters.last}`, clear: { last: null } });
    if (filters.from || filters.to) c.push({ key: 'date', label: `Date: ${filters.from ? date(filters.from) : 'any'} – ${filters.to ? date(filters.to) : 'any'}`, clear: { from: null, to: null } });
    if (filters.orgUnitId) c.push({ key: 'org', label: `Org unit: ${name(units.data?.units, filters.orgUnitId, (u) => u.name)} and below`, clear: { orgUnitId: null } });
    if (filters.traderId) c.push({ key: 'trader', label: `Trader: ${name(traders.data?.traders, filters.traderId, (t) => `${t.display_name}${t.left_at ? ' (left)' : ''}`)}`, clear: { traderId: null } });
    if (filters.lineId) c.push({ key: 'line', label: `Line: ${name(lines.data?.lines, filters.lineId, (l) => l.name)}`, clear: { lineId: null } });
    if (filters.lineName) c.push({ key: 'lineName', label: `Line name contains “${filters.lineName}”`, clear: { lineName: null } });
    if (filters.lineType) c.push({ key: 'lt', label: `Wire type: ${LINE_TYPE_LABEL[filters.lineType] || filters.lineType}`, clear: { lineType: null } });
    if (filters.direction) c.push({ key: 'dir', label: `Direction: ${filters.direction}`, clear: { direction: null } });
    if (filters.mediaType) c.push({ key: 'mt', label: `Type: ${MEDIA_LABEL[filters.mediaType] || filters.mediaType}`, clear: { mediaType: null } });
    if (filters.quality) c.push({ key: 'qa', label: `Audio quality: ${QUALITY_FILTER[filters.quality] || filters.quality}`, clear: { quality: null } });
    if (filters.speech) c.push({ key: 'sp', label: `Speech: ${SPEECH_LABEL[filters.speech] || filters.speech}`, clear: { speech: null } });
    if (filters.counterparty) c.push({ key: 'cp', label: `Counterparty contains “${filters.counterparty}”`, clear: { counterparty: null } });
    if (filters.cli) c.push({ key: 'cli', label: `CLI contains “${filters.cli}”`, clear: { cli: null } });
    if (filters.dialled) c.push({ key: 'dialled', label: `Number dialled contains “${filters.dialled}”`, clear: { dialled: null } });
    if (filters.callRef) c.push({ key: 'ref', label: `Reference: ${filters.callRef}`, clear: { callRef: null } });
    if (filters.minDurationSec) c.push({ key: 'dur', label: `At least ${filters.minDurationSec} s`, clear: { minDurationSec: null } });
    if (filters.onHold) c.push({ key: 'hold', label: filters.onHold === 'true' ? 'On legal hold' : 'Not on legal hold', clear: { onHold: null } });
    if (filters.reviewed) c.push({ key: 'rev', label: filters.reviewed === 'true' ? 'Reviewed by me' : 'Not reviewed by me', clear: { reviewed: null } });
    if (filters.status) c.push({ key: 'st', label: `Status: ${filters.status}`, clear: { status: null } });
    if (filters.recorderId) c.push({ key: 'rec', label: `Recorder: ${name(sources.data?.recorders, filters.recorderId, (x) => x.name)}`, clear: { recorderId: null } });
    if (filters.integrationId) c.push({ key: 'src', label: `Source: ${name(sources.data?.integrations, filters.integrationId, (x) => x.name)}`, clear: { integrationId: null } });
    if (filters.cfKey) c.push({ key: 'cf', label: `${(sources.data?.customFields || []).find((x) => x.key === filters.cfKey)?.label || filters.cfKey}${filters.cfValue ? ` contains “${filters.cfValue}”` : ' is set'}`, clear: { cfKey: null, cfValue: null } });
    const btChips: [keyof Filters, string][] = [['btUser', 'Turret user'], ['btTurret', 'Turret'], ['btCallId', 'Turret call id'], ['btSlot', 'DDI slot'], ['btCallType', 'Call type'], ['btDevice', 'Device'], ['btTalkState', 'Talk state'], ['btIntercom', 'Intercom group']];
    for (const [k, label] of btChips) if (filters[k]) c.push({ key: k, label: `${label}: ${filters[k]}`, clear: { [k]: null } });
    if (filters.metadataStatus) c.push({ key: 'md', label: filters.metadataStatus === 'siprec_only' ? 'Not enriched (SIPREC metadata only)' : filters.metadataStatus === 'source' ? 'Metadata from the call source' : 'Enriched with call metadata', clear: { metadataStatus: null } });
    return c;
  }, [filters, units.data, traders.data, lines.data, sources.data]);

  // only rows this user can act on (export or hold, per org unit) can be selected
  const selectable = (r: RecordingRow) => r.status === 'archived' && (r.can.export || r.can.hold);
  const allOnPage = rows.some(selectable) && rows.filter(selectable).every((r) => selected.has(r.id));
  const toggleRow = (id: number) => setSelected((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const togglePage = () => setSelected((s) => {
    const n = new Set(s);
    rows.forEach((r) => (allOnPage ? n.delete(r.id) : selectable(r) && n.add(r.id)));
    return n;
  });
  const ids = useMemo(() => [...selected], [selected]);
  const offPage = ids.filter((i) => !rows.some((r) => r.id === i)).length;
  const range: [Date | null, Date | null] = [filters.from ? new Date(filters.from) : null, filters.to ? new Date(filters.to) : null];
  const clearAll = () => { setQ(''); setParams(new URLSearchParams(playId ? { play: String(playId) } : undefined)); };
  /** One result cell. */
  const cell = (k: ColumnKey, r: RecordingRow) => {
    switch (k) {
      case 'duration': return <Text size="sm">{r.media_type === 'chat' ? `${r.message_count ?? 0} msg` : duration(r.duration_ms)}</Text>;
      case 'trader': return <>
        <Text size="sm">{r.trader_name || r.local_party || '—'}</Text>
        {(r.parts || 1) > 1 && <Tooltip label="Moved between loggers during the call: one call, archived in parts. Replay, download and export join them."><Badge size="xs" variant="light" color="blue">{r.parts} parts</Badge></Tooltip>}
        {(r.bt_user || r.bt_turret) && <Text size="xs" c="dimmed">{[r.bt_user, r.bt_turret, r.bt_call_types].filter(Boolean).join(' · ')}</Text>}
      </>;
      case 'line': return <Group gap={6} wrap="nowrap"><LineTypeBadge type={r.line_type} /><Text size="sm" lineClamp={1}>{r.line_name || r.subject || '—'}</Text></Group>;
      case 'cli': return <Text size="sm" className="mono">{r.cli || '—'}</Text>;
      case 'dialled': return <Text size="sm" className="mono">{r.dialled || '—'}</Text>;
      case 'counterparty': return <Text size="sm">{r.counterparty || r.remote_party || '—'}</Text>;
      case 'direction': return <Text size="sm">{r.direction || '—'}</Text>;
      case 'channel': return <Text size="sm">{r.channel ? CHANNEL_LABEL[r.channel] || r.channel : '—'}</Text>;
      case 'source': return <Text size="sm">{r.integration_name || '—'}</Text>;
      case 'callRef': return <Text size="xs" className="mono" lineClamp={1} maw={220} title={r.call_ref || undefined}>{r.call_ref || '—'}</Text>;
      case 'org': return <Text size="sm">{r.org_unit_name}</Text>;
      case 'router': return <Text size="sm">{r.router_name || '—'}</Text>;
      case 'logger': return <Tooltip label={r.integration_name || 'unknown source'} disabled={!r.integration_name}><Text size="sm">{r.recorder_name || '—'}</Text></Tooltip>;
      case 'retention': return <Text size="sm">{date(r.retention_until)}</Text>;
      case 'status': return (
        <Group gap={4} wrap="nowrap">
          {r.reviewed_by_me && <Tooltip label="Reviewed by you"><IconChecks size={16} role="img" aria-label="Reviewed by you" color="var(--mantine-color-green-7)" /></Tooltip>}
          {r.active_holds > 0 && <Tooltip label="On legal hold"><IconLock size={16} role="img" aria-label="On legal hold" color="var(--mantine-color-orange-7)" /></Tooltip>}
          {r.integrity_status === 'ok' && <Tooltip label="Integrity verified"><IconShieldCheck size={16} role="img" aria-label="Integrity verified" color="var(--mantine-color-green-7)" /></Tooltip>}
          {r.integrity_status === 'failed' && <Tooltip label="Integrity check failed"><IconShieldX size={16} role="img" aria-label="Integrity check failed" color="var(--mantine-color-red-7)" /></Tooltip>}
          {r.metadata_status === 'siprec_only' && <Tooltip label="Recorded from SIPREC only — no call metadata matched yet"><Badge size="xs" color="yellow" variant="light">SIPREC only</Badge></Tooltip>}
          {r.status === 'purged' && <Badge size="xs" color="gray">purged</Badge>}
        </Group>
      );
      default: return null;
    }
  };
  const viewerLabel = session?.viewerTimeZone?.source === 'site' ? `Your site (${session.viewerTimeZone.siteName})` : 'Your time (console default)';
  const hiddenActive = ADVANCED.filter((k) => filters[k as keyof Filters]).length;

  return (
    <>
      <PageHeader title="Search & replay" description="Search the words said on calls (transcripts) and written in chats, as well as parties, CLI, number dialled, line names, references and notes. Every search and replay is audited." />
      <Card withBorder mb="sm">
        <form onSubmit={(e) => { e.preventDefault(); applyAll(); }}>
          <Group align="flex-end" gap="sm" wrap="wrap">
            <TextInput style={{ flex: '1 1 260px' }} label="Search" placeholder='Words said or written, a name, number or line, e.g. "rates desk" or fx -spot'
              description={filters.qIn === 'content' ? 'Searching only what was said on calls and written in chats' : undefined}
              leftSection={<IconSearch size={16} />} value={q} onChange={(e) => setQ(e.currentTarget.value)}
              rightSection={q ? <ActionIcon variant="subtle" color="gray" onClick={() => { setQ(''); set({ q: null }); }} aria-label="Clear search text"><IconX size={14} /></ActionIcon> : null} />
            <DatePickerInput type="range" label="Date" placeholder="Any time" clearable style={{ flex: '0 1 260px' }} value={range}
              onChange={([a, b]) => set({ last: null, from: a ? dayjs(a).startOf('day').toISOString() : null, to: b ? dayjs(b).endOf('day').toISOString() : null })} />
            <div>
              <Text size="sm" fw={500} mb={4}>Search in</Text>
              <Tooltip label="Transcripts and chats only: match the words said on calls and written in chats, not names, numbers, line names or notes" multiline maw={320}>
                <SegmentedControl value={filters.qIn === 'content' ? 'content' : 'all'} onChange={(v) => set({ qIn: v === 'content' ? 'content' : null })}
                  data={[{ value: 'all', label: 'Everything' }, { value: 'content', label: 'Transcripts & chats' }]} />
              </Tooltip>
            </div>
            <Button type="submit">Search</Button>
            <Tooltip label={dataUpdatedAt ? `Last updated ${new Date(dataUpdatedAt).toLocaleTimeString()}` : 'Refresh'}>
              <Button variant="default" leftSection={<IconRefresh size={16} />} loading={isFetching} disabled={!hasFilter} onClick={() => refetch()}>Refresh</Button>
            </Tooltip>
            <Button variant="default" leftSection={<IconAdjustments size={16} />} onClick={toggle} aria-expanded={advanced}
              rightSection={hiddenActive ? <Badge size="xs" circle>{hiddenActive}</Badge> : null}>Filters</Button>
            <SavedSearches params={params.toString()} canSave={hasFilter} onOpen={(p) => { setSelected(new Set()); setParams(new URLSearchParams(p), { replace: false }); }} />
          </Group>
          <Group gap="xs" mt="sm" align="center">
            <Text size="sm" c="dimmed">Last:</Text>
            <Chip.Group multiple={false} value={filters.last || ''} onChange={(v) => set({ last: (v as string) || null, from: null, to: null })}>
              <Group gap={6}>
                {LAST.map((l) => (
                  <Chip key={l.value} value={l.value} size="xs" variant="outline"
                    onClick={() => { if (filters.last === l.value) set({ last: null }); }}>{l.label}</Chip>
                ))}
              </Group>
            </Chip.Group>
          </Group>
          <Collapse in={advanced}>
            <Text size="xs" c="dimmed" mt="sm">Lists apply at once. Text boxes apply when you press Enter or leave the box.</Text>
            <FilterSection title="Who and where">
              <OrgUnitSelect label="Org unit (and everything below)" value={filters.orgUnitId || null} onChange={(v) => set({ orgUnitId: v })} clearable />
              <Select label="Trader" searchable clearable placeholder="Any" value={filters.traderId || null} onChange={(v) => set({ traderId: v })}
                data={traderOptions(traders.data?.traders)} />
              <Select label="Line" searchable clearable placeholder="Any" value={filters.lineId || null} onChange={(v) => set({ lineId: v })}
                data={options(lines.data?.lines, (l) => l.id, (l) => l.name)} />
              <TextInput label="Line name contains" value={text.lineName}
                onChange={(e) => setText({ ...text, lineName: e.currentTarget.value })} onBlur={applyAll} />
              <Select label="Wire type" clearable placeholder="Any" value={filters.lineType || null} onChange={(v) => set({ lineType: v })}
                data={Object.entries(LINE_TYPE_LABEL).map(([value, label]) => ({ value, label }))} />
              <TextInput label="Counterparty contains" value={text.counterparty}
                onChange={(e) => setText({ ...text, counterparty: e.currentTarget.value })} onBlur={applyAll} />
            </FilterSection>
            <FilterSection title="Call">
              <TextInput label="CLI contains" placeholder="Calling number" value={text.cli}
                onChange={(e) => setText({ ...text, cli: e.currentTarget.value })} onBlur={applyAll} />
              <TextInput label="Number dialled contains" value={text.dialled}
                onChange={(e) => setText({ ...text, dialled: e.currentTarget.value })} onBlur={applyAll} />
              <TextInput label="Call reference / Call-ID / UUID" value={text.callRef}
                onChange={(e) => setText({ ...text, callRef: e.currentTarget.value })} onBlur={applyAll} />
              <NumberInput label="Minimum duration (seconds)" min={0} value={text.minDurationSec}
                onChange={(v) => setText({ ...text, minDurationSec: String(v ?? '') })} onBlur={applyAll} />
              <Select label="Direction" clearable placeholder="Any" value={filters.direction || null} onChange={(v) => set({ direction: v })}
                data={['inbound', 'outbound', 'internal', 'unknown']} />
              <Select label="Type" clearable placeholder="Any" value={filters.mediaType || null} onChange={(v) => set({ mediaType: v })}
                data={[{ value: 'voice', label: 'Calls' }, { value: 'video', label: 'Video meetings' }, { value: 'chat', label: 'Chats and messages' }]} />
            </FilterSection>
            <FilterSection title="Review and status">
              {can('recordings.review') && (
                <Select label="My review" clearable placeholder="Any" value={filters.reviewed || null} onChange={(v) => set({ reviewed: v })}
                  data={[{ value: 'false', label: 'Not reviewed by me' }, { value: 'true', label: 'Reviewed by me' }]} />
              )}
              <Select label="Legal hold" clearable placeholder="Any" value={filters.onHold || null} onChange={(v) => set({ onHold: v })}
                data={[{ value: 'true', label: 'On hold' }, { value: 'false', label: 'Not on hold' }]} />
              <Select label="Status" clearable placeholder="Any" value={filters.status || null} onChange={(v) => set({ status: v })}
                data={[{ value: 'archived', label: 'Archived' }, { value: 'purged', label: 'Purged (metadata only)' }]} />
              <Select label="Audio quality" clearable placeholder="Any" value={filters.quality || null} onChange={(v) => set({ quality: v })}
                data={Object.entries(QUALITY_FILTER).map(([value, label]) => ({ value, label }))} />
              <Select label="Speech" clearable placeholder="Any" value={filters.speech || null} onChange={(v) => set({ speech: v })}
                data={Object.entries(SPEECH_LABEL).map(([value, label]) => ({ value, label }))} />
              <Select label="Metadata" clearable placeholder="Any" value={filters.metadataStatus || null} onChange={(v) => set({ metadataStatus: v })}
                data={[{ value: 'siprec_only', label: 'Not enriched (SIPREC only)' }, { value: 'enriched', label: 'Enriched with turret metadata' }, { value: 'source', label: 'From the call source (Cisco BiB or IPTrade)' }]} />
            </FilterSection>
            <FilterSection title="Source">
              <Select label="Source" searchable clearable placeholder="Any" value={filters.integrationId || null} onChange={(v) => set({ integrationId: v })}
                data={options(sources.data?.integrations, (x) => x.id, (x) => x.name)} />
              <Select label="Recorder" searchable clearable placeholder="Any" value={filters.recorderId || null} onChange={(v) => set({ recorderId: v })}
                data={options(sources.data?.recorders, (x) => x.id, (x) => x.name)} />
              {(sources.data?.customFields || []).length > 0 && <>
                <Select label="Custom field" searchable clearable placeholder="Any" value={filters.cfKey || null} onChange={(v) => set({ cfKey: v, ...(v ? {} : { cfValue: null }) })}
                  data={(sources.data?.customFields || []).map((x) => ({ value: x.key, label: x.label }))} />
                <TextInput label="Custom field value contains" disabled={!filters.cfKey} defaultValue={filters.cfValue || ''} key={filters.cfKey || 'none'}
                  onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); set({ cfValue: e.currentTarget.value || null }); } }} onBlur={(e) => set({ cfValue: e.currentTarget.value || null })} />
              </>}
            </FilterSection>
            {(sources.data?.bt || BT_KEYS.some((k) => filters[k])) && (
              <FilterSection title="BT turret (IPTrade SIPREC)">
                <TextInput label="Turret user / login" placeholder="UserID or a participant's login" value={text.btUser}
                  onChange={(e) => setText({ ...text, btUser: e.currentTarget.value })} onBlur={applyAll} />
                <TextInput label="Turret" placeholder="TurretID" value={text.btTurret}
                  onChange={(e) => setText({ ...text, btTurret: e.currentTarget.value })} onBlur={applyAll} />
                <TextInput label="Turret call id" placeholder="IPTrade CallID" value={text.btCallId}
                  onChange={(e) => setText({ ...text, btCallId: e.currentTarget.value })} onBlur={applyAll} />
                <TextInput label="DDI slot" value={text.btSlot}
                  onChange={(e) => setText({ ...text, btSlot: e.currentTarget.value })} onBlur={applyAll} />
                <TextInput label="Intercom group" placeholder="e.g. 9000" value={text.btIntercom}
                  onChange={(e) => setText({ ...text, btIntercom: e.currentTarget.value })} onBlur={applyAll} />
                <Select label="Call type" clearable placeholder="Any" value={filters.btCallType || null} onChange={(v) => set({ btCallType: v })} data={BT_CALL_TYPES} />
                <Select label="Device" clearable placeholder="Any" value={filters.btDevice || null} onChange={(v) => set({ btDevice: v })} data={BT_DEVICES} />
                <Select label="Talk state (TPO)" clearable placeholder="Any" value={filters.btTalkState || null} onChange={(v) => set({ btTalkState: v })} data={BT_TALK} />
              </FilterSection>
            )}
            <Group mt="md" justify="space-between" align="flex-end">
              <Select label="Sort" w={220} allowDeselect={false} value={filters.sort || (filters.q ? 'relevance' : 'start_desc')} onChange={(v) => set({ sort: v })}
                data={[{ value: 'relevance', label: 'Best match' }, { value: 'start_desc', label: 'Newest first' }, { value: 'start_asc', label: 'Oldest first' },
                  { value: 'duration_desc', label: 'Longest first' }, { value: 'duration_asc', label: 'Shortest first' }]} />
              <Group gap="xs">
                {hiddenActive > 0 && <Button variant="subtle" color="gray" onClick={clearAll}>Clear filters</Button>}
                <Button type="submit">Apply</Button>
              </Group>
            </Group>
          </Collapse>
        </form>
      </Card>

      {chips.length > 0 && (
        <Group gap={6} mb="sm" aria-label="Active filters">
          {chips.map((c) => <Pill key={c.key} withRemoveButton onRemove={() => set(c.clear)} removeButtonProps={{ 'aria-label': `Remove filter ${c.label}` }}>{c.label}</Pill>)}
          <Button size="compact-xs" variant="subtle" color="gray" onClick={clearAll}>Clear all</Button>
        </Group>
      )}

      <Group justify="space-between" mb="xs" mih={30}>
        <Group gap="xs">
          <Text size="sm" c="dimmed" aria-live="polite">{hasFilter && data ? `${data.total.toLocaleString()} recording${data.total === 1 ? '' : 's'}` : ' '}{hasFilter && isFetching ? ' · loading…' : ''}</Text>
          {hasFilter && (
            <Menu position="bottom-start" closeOnItemClick={false} withinPortal>
              <Menu.Target><Button size="compact-xs" variant="subtle" color="gray" leftSection={<IconColumns size={14} />}>Columns</Button></Menu.Target>
              <Menu.Dropdown mah={420} style={{ overflowY: 'auto' }}>
                <Menu.Label>Show columns</Menu.Label>
                {COLUMNS.map((c) => (
                  <Menu.Item key={c.key} onClick={() => toggleCol(c.key)} leftSection={<Checkbox size="xs" checked={show(c.key)} readOnly tabIndex={-1} aria-hidden />}>{c.label}</Menu.Item>
                ))}
                <Menu.Divider />
                <Menu.Item onClick={() => toggleCol('allClocks')} leftSection={<Checkbox size="xs" checked={show('allClocks')} readOnly tabIndex={-1} aria-hidden />}>Start: show all three clocks</Menu.Item>
                <Menu.Divider />
                <Menu.Item onClick={resetCols} c="dimmed">Reset to default columns</Menu.Item>
              </Menu.Dropdown>
            </Menu>
          )}
          {hasFilter && data && data.total > 0 && (
            <Tooltip label={`Download all ${data.total.toLocaleString()} results as a spreadsheet (up to 50,000 rows), with every column. The export is audited.`}>
              <Button size="compact-xs" variant="subtle" color="gray" component="a" href={`/api/recordings/export.csv?${data.query}`}
                leftSection={<IconDownload size={14} />}>Export CSV</Button>
            </Tooltip>
          )}
        </Group>
        {selected.size > 0 && (
          <Group gap="xs">
            <Text size="sm">{selected.size} selected{offPage ? ` (${offPage} on other pages)` : ''}</Text>
            {can('exports.create') && <Button size="xs" leftSection={<IconFileExport size={14} />} onClick={() => setExportOpen(true)}>Export</Button>}
            {can('holds.manage') && <Button size="xs" color="orange" variant="light" leftSection={<IconGavel size={14} />} onClick={() => setHoldOpen(true)}>Legal hold</Button>}
            <Button size="xs" variant="subtle" color="gray" onClick={() => setSelected(new Set())}>Clear selection</Button>
          </Group>
        )}
      </Group>
      <ErrorAlert error={hasFilter ? error : null} />
      {!hasFilter ? (
        <Card withBorder>
          <Stack align="center" gap="xs" py="xl">
            <Text c="dimmed">Apply a search or filter to see recordings.</Text>
          </Stack>
        </Card>
      ) : !data && !error ? <Loading /> : (
        <Card withBorder p={0}>
          <Table.ScrollContainer minWidth={360 + 120 * visible.length}>
            <Table>
              <Table.Thead>
                <Table.Tr>
                  <Table.Th w={36}><Checkbox checked={allOnPage} onChange={togglePage} disabled={!rows.some(selectable)} aria-label="Select all on this page" /></Table.Th>
                  <Table.Th w={40}><VisuallyHidden>Play</VisuallyHidden></Table.Th>
                  <Table.Th>Start</Table.Th>
                  {visible.map((c) => <Table.Th key={c.key} w={c.key === 'status' ? 90 : undefined}>{c.label}</Table.Th>)}
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {rows.length === 0 && (
                  <Table.Tr>
                    <Table.Td colSpan={colCount}>
                      <Stack align="center" gap="xs" py="lg">
                        <Text c="dimmed">No recordings match.</Text>
                        {chips.length > 0 && (
                          <Group gap="xs">
                            {(filters.from || filters.to || filters.last) && <Button size="xs" variant="light" onClick={() => set({ from: null, to: null, last: null })}>Search all dates</Button>}
                            <Button size="xs" variant="default" onClick={clearAll}>Clear all filters</Button>
                          </Group>
                        )}
                      </Stack>
                    </Table.Td>
                  </Table.Tr>
                )}
                {rows.map((r) => (
                  <Fragment key={r.id}>
                  <Table.Tr className={r.snippet ? 'clickable-row has-snippet' : 'clickable-row'} data-playing={r.id === playId || undefined} aria-selected={r.id === playId}
                    onClick={() => (r.media_type === 'chat' ? navigate(`/recordings/${r.id}`) : play(r.id))} c={r.status === 'purged' ? 'dimmed' : undefined}>
                    <Table.Td onClick={(e) => e.stopPropagation()}>
                      <Checkbox checked={selected.has(r.id)} disabled={!selectable(r)} onChange={() => toggleRow(r.id)}
                        aria-label={`Select recording ${dateTime(r.start_time)}`} />
                    </Table.Td>
                    <Table.Td onClick={(e) => e.stopPropagation()}>
                      {r.id === playId
                        ? <Tooltip label="Playing below"><ActionIcon variant="filled" radius="xl" size="sm" aria-label="Now playing"><IconVolume size={14} /></ActionIcon></Tooltip>
                        : r.media_type === 'chat'
                          ? <Tooltip label="Chat — click to read"><IconMessages size={18} role="img" aria-label="Chat" color="var(--mantine-color-blue-7)" /></Tooltip>
                          : r.status === 'archived' && r.can.replay && (
                          <Tooltip label="Play here"><ActionIcon variant="light" radius="xl" size="sm" onClick={() => play(r.id)} aria-label={`Play recording ${dateTime(r.start_time)}`}><IconPlayerPlay size={14} /></ActionIcon></Tooltip>
                        )}
                    </Table.Td>
                    <Table.Td>
                      {/* UTC and the archived site's clock always; the viewer's own clock in the tooltip, or as a line with "all three clocks" */}
                      <Tooltip label={`${viewerLabel}: ${dateTimeIn(r.start_time, session?.viewerTimeZone?.zone)}`} openDelay={400} disabled={show('allClocks')}>
                        <Anchor component={Link} to={`/recordings/${r.id}`} className="row-link" size="sm" onClick={(e) => e.stopPropagation()}>{utcTime(r.start_time)}</Anchor>
                      </Tooltip>
                      <Text size="xs" c="dimmed">
                        {r.site_unit_id ? 'Site' : 'Archive default'}: {recordedTime(r.start_time, r.time_zone, r.recorded_local_start)}
                      </Text>
                      {show('allClocks') && <Text size="xs" c="dimmed">{viewerLabel}: {dateTimeIn(r.start_time, session?.viewerTimeZone?.zone)}</Text>}
                      {r.channel && r.channel !== 'siprec' && <Badge size="xs" variant="light" ml={6}>{CHANNEL_LABEL[r.channel] || r.channel}</Badge>}
                      {r.quality_flag && r.quality_flag !== 'ok' && <Tooltip label={r.quality_reason || 'Open the recording for how the audio was judged'} multiline maw={420}><Badge size="xs" color={r.quality_flag === 'no_audio' ? 'red' : 'orange'} variant="light" ml={6}>{QUALITY_LABEL[r.quality_flag]}</Badge></Tooltip>}
                      {r.speech_flag && r.speech_flag !== 'speech' && r.quality_flag !== 'no_audio' && <Tooltip label={r.speech_reason || SPEECH_LABEL[r.speech_flag]} multiline maw={360}><Badge size="xs" color="yellow" variant="light" ml={6}>{SPEECH_LABEL[r.speech_flag]}</Badge></Tooltip>}
                    </Table.Td>
                    {visible.map((c) => <Table.Td key={c.key}>{cell(c.key, r)}</Table.Td>)}
                  </Table.Tr>
                  {r.snippet && (
                    <Table.Tr className="snippet-row" onClick={() => navigate(`/recordings/${r.id}`)} style={{ cursor: 'pointer' }}>
                      <Table.Td />
                      <Table.Td colSpan={2 + visible.length} pt={0}>
                        <Snippet text={r.snippet} source={r.snippet_source} />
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
      {hasFilter && data && data.total > data.pageSize && (
        <Group justify="center" mt="md">
          <Pagination total={Math.ceil(data.total / data.pageSize)} value={data.page} onChange={(p) => set({ page: String(p) })} />
        </Group>
      )}
      {playId && (
        <PlaybackPanel recordingId={playId} onClose={onClosePlayer} onPrev={onPrev} onNext={onNext}
          position={playPos >= 0 && data ? `${((data.page - 1) * data.pageSize + playPos + 1).toLocaleString()} of ${data.total.toLocaleString()}` : null} />
      )}
      <ExportModal ids={ids} opened={exportOpen} onClose={() => setExportOpen(false)} />
      <HoldModal ids={ids} opened={holdOpen} onClose={() => setHoldOpen(false)} />
    </>
  );
}
