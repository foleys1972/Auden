import {
  Alert, Anchor, Badge, Button, Card, Code, Collapse, Grid, Group, ScrollArea, Stack, Table, Tabs, Text, Textarea, Title, Tooltip, UnstyledButton,
} from '@mantine/core';
import { IconArrowLeft, IconChecks, IconDownload, IconChevronDown, IconChevronLeft, IconChevronRight, IconFileExport, IconInfoCircle, IconGavel, IconLock, IconShieldCheck } from '@tabler/icons-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { hasNeighbour, loadReviewList, neighbour, overallPosition, resultsUrl } from '../reviewList';
import { api } from '../api';
import { useAuth } from '../auth';
import type { AuditEntry, RecordingDetail } from '../types';
import { ErrorAlert, LineTypeBadge, Loading, notifyError, notifyOk } from '../components/common';
import { ExportModal, HoldModal } from '../components/ActionModals';
import { Player, type PlayerHandle } from '../components/Player';
import { ChatView } from '../components/ChatView';
import { CallMetadata } from '../components/CallMetadata';
import { ARCHIVE_FORMAT_LABEL, CODEC_LABEL, WIRE_CODEC_LABEL, dateTimeIn, recordedTime, utcTime, bytes, CHANNEL_LABEL, date, dateTime, duration, QUALITY_LABEL, SPEECH_LABEL } from '../format';

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <Table.Tr>
      <Table.Td w={180}><Text size="sm" c="dimmed">{label}</Text></Table.Td>
      <Table.Td><Text size="sm" component="div">{children ?? '—'}</Text></Table.Td>
    </Table.Tr>
  );
}

/** A heading inside the Details tab. */
function Section({ title, first }: { title: string; first?: boolean }) {
  return <Text size="xs" fw={700} tt="uppercase" c="dimmed" mt={first ? 0 : 'lg'} mb={4} style={{ letterSpacing: '0.04em' }}>{title}</Text>;
}

const TECH_KEY = 'rc-recording-tech';

/** The codec each side of the call arrived in on the network (before the logger decoded it). */
function capturedCodec(rec: RecordingDetail) {
  const sides = (rec.quality?.streams || []).filter((s) => s.codec);
  if (sides.length) {
    const names = [...new Set(sides.map((s) => s.codec as string))];
    if (names.length === 1) return `${WIRE_CODEC_LABEL[names[0]] || names[0]}${sides.length > 1 ? ' (both sides)' : ''}`;
    return sides.map((s) => `${s.label === '1' ? 'TX' : s.label === '2' ? 'RX' : `stream ${s.label}`}: ${WIRE_CODEC_LABEL[s.codec as string] || s.codec}`).join(' · ');
  }
  if (typeof rec.call_meta?.audio_codec_id === 'string') return rec.call_meta.audio_codec_id;
  return 'not reported (recorded before the logger reported codecs)';
}

/** What the archive holds: encoding, layout and sample rate. */
function archiveCodec(rec: RecordingDetail) {
  const enc = [...new Set(rec.streams.map((s) => CODEC_LABEL[s.codec || 'pcm_s16le'] || s.codec || ''))].join(', ');
  const rates = [...new Set(rec.streams.map((s) => s.sample_rate).filter(Boolean))].map((r) => `${r / 1000} kHz`).join(' / ');
  const layout = rec.archive_format === 'stereo' ? 'one stereo file (TX left, RX right)' : rec.archive_format === 'mono' ? 'one mono file (sides mixed)' : `${rec.streams.length} file${rec.streams.length === 1 ? '' : 's'}, one per side`;
  return `${enc}, ${layout}${rates ? `, ${rates}` : ''}`;
}

export function RecordingPage() {
  const id = Number(useParams().id);
  const nav = useNavigate();
  const qc = useQueryClient();
  const { can, session } = useAuth();
  const player = useRef<PlayerHandle>(null);
  // the search this recording was opened from: Previous/Next run through all its results, page by page
  const list = useMemo(() => loadReviewList(), [id]); // eslint-disable-line react-hooks/exhaustive-deps
  const position = overallPosition(list, id);
  const hasPrev = hasNeighbour(list, id, -1);
  const hasNext = hasNeighbour(list, id, 1);
  const [moving, setMoving] = useState(false);
  const goTo = useCallback(async (dir: 1 | -1) => {
    if (!list || moving) return;
    setMoving(true);
    try {
      const to = await neighbour(list, id, dir);
      if (to) nav(`/recordings/${to}`);
    } catch (err) { notifyError(err); } finally { setMoving(false); }
  }, [list, id, moving, nav]);
  const [now, setNow] = useState(0);
  const [exportOpen, setExportOpen] = useState(false);
  const [holdOpen, setHoldOpen] = useState(false);
  const [notes, setNotes] = useState<string | null>(null);
  // technical details (codecs, SIP ids, per-stream packets, raw metadata) stay folded unless the user opened them before
  const [tech, setTech] = useState(() => { try { return localStorage.getItem(TECH_KEY) === '1'; } catch { return false; } });
  const toggleTech = () => setTech((v) => { try { localStorage.setItem(TECH_KEY, v ? '0' : '1'); } catch { /* ignore */ } return !v; });

  const { data: rec, isLoading, error } = useQuery({ queryKey: ['recording', id], queryFn: () => api.get<RecordingDetail>(`/api/recordings/${id}`) });
  const auditQ = useQuery({
    queryKey: ['recording-audit', id],
    queryFn: () => api.get<{ entries: AuditEntry[] }>(`/api/recordings/${id}/audit`),
    enabled: can('audit.view'),
  });
  useEffect(() => { if (rec) setNotes(rec.notes || ''); }, [rec]);

  // keyboard: Space play/pause, ←/→ 5 s, [ ] previous/next transcript line, P/N previous/next call
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (e.ctrlKey || e.metaKey || e.altKey || t.closest('input, textarea, select, [contenteditable="true"], [role="dialog"]')) return;
      const segs = rec?.call?.transcript || rec?.transcript || [];
      const ms = (player.current?.time() ?? 0) * 1000;
      if (e.key === ' ' && !t.closest('button, a')) { e.preventDefault(); player.current?.playPause(); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); player.current?.skip(-5); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); player.current?.skip(5); }
      else if (e.key === ']') { const s = segs.find((x) => x.start_ms > ms + 250); if (s) player.current?.seek(s.start_ms / 1000); }
      else if (e.key === '[') { const s = [...segs].reverse().find((x) => x.start_ms < ms - 1000); player.current?.seek(s ? s.start_ms / 1000 : 0); }
      else if ((e.key === 'n' || e.key === 'N') && hasNext) goTo(1);
      else if ((e.key === 'p' || e.key === 'P') && hasPrev) goTo(-1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [rec, hasNext, hasPrev, goTo]);

  const reviewedByMe = !!rec?.reviews.some((r) => r.user_id === session!.user.id);
  const review = useMutation({
    mutationFn: (reviewed: boolean) => api.put(`/api/recordings/${id}/review`, { reviewed }),
    onSuccess: (_d, reviewed) => {
      qc.invalidateQueries({ queryKey: ['recording', id] });
      qc.invalidateQueries({ queryKey: ['recordings'] });
      qc.invalidateQueries({ queryKey: ['recording-audit', id] });
      if (reviewed && hasNext) notifyOk('Marked as reviewed — press N for the next call');
    },
    onError: notifyError,
  });

  const saveNotes = useMutation({
    mutationFn: () => api.put(`/api/recordings/${id}/notes`, { notes }),
    onSuccess: () => { notifyOk('Notes saved'); qc.invalidateQueries({ queryKey: ['recording', id] }); },
    onError: notifyError,
  });
  const verify = useMutation({
    mutationFn: () => api.post<{ ok: boolean; checks: { file: string; ok: boolean }[] }>(`/api/recordings/${id}/verify`),
    onSuccess: (r) => {
      if (r.ok) notifyOk(`All ${r.checks.length} files match their archived SHA-256 hashes`);
      else notifyError(`Integrity check FAILED: ${r.checks.filter((c) => !c.ok).map((c) => c.file).join(', ')}`);
      qc.invalidateQueries({ queryKey: ['recording', id] });
      qc.invalidateQueries({ queryKey: ['recording-audit', id] });
    },
    onError: notifyError,
  });

  if (isLoading) return <Loading />;
  if (error || !rec) return <ErrorAlert error={error} />;
  const archived = rec.status === 'archived';
  const has = (perm: string) => rec.permissions.includes(perm); // rights for this recording's org unit
  const activeHolds = rec.holds.filter((h) => h.status === 'active');
  const local = rec.streams.find((s) => s.role === 'local');
  const remote = rec.streams.find((s) => s.role === 'remote');
  const isChat = rec.media_type === 'chat';
  const hasAudio = rec.streams.length > 0;

  return (
    <>
      <Group mb="sm" justify="space-between">
        <Button variant="subtle" size="xs" component={Link} to={resultsUrl(list)} leftSection={<IconArrowLeft size={14} />}>Back to results</Button>
        {position && (
          <Group gap="xs">
            <Text size="xs" c="dimmed">{position.n.toLocaleString()} of {position.total.toLocaleString()} results</Text>
            <Button variant="default" size="xs" onClick={() => goTo(-1)} disabled={!hasPrev || moving}
              leftSection={<IconChevronLeft size={14} />} aria-keyshortcuts="P">Previous</Button>
            <Button variant="default" size="xs" onClick={() => goTo(1)} disabled={!hasNext || moving} loading={moving}
              rightSection={<IconChevronRight size={14} />} aria-keyshortcuts="N">Next</Button>
          </Group>
        )}
      </Group>
      <Group justify="space-between" align="flex-start" mb="md" wrap="wrap">
        <div>
          <Group gap="xs">
            <Title order={2}>{isChat ? (rec.subject || 'Chat') : (rec.trader_name || rec.local_party || 'Recording')}</Title>
            {!isChat && <Text c="dimmed" fz="lg">↔ {rec.counterparty || rec.remote_party || 'unknown'}</Text>}
          </Group>
          <Group gap="xs" mt={4}>
            <Text size="sm" c="dimmed">{dateTime(rec.start_time)} · {isChat ? `${new Set(rec.messages.map((m) => m.source_msg_id)).size || '—'} messages${rec.trader_name ? ` · ${rec.trader_name}` : ''}` : duration(rec.duration_ms)}</Text>
            {rec.channel && rec.channel !== 'siprec' && <Badge variant="light">{CHANNEL_LABEL[rec.channel] || rec.channel}</Badge>}
            {rec.media_type === 'video' && <Badge variant="light" color="grape">video kept</Badge>}
            {rec.speech_flag && rec.speech_flag !== 'speech' && rec.quality_flag !== 'no_audio' && <Tooltip label={rec.speech_reason || SPEECH_LABEL[rec.speech_flag]} multiline maw={360}><Badge variant="light" color="yellow">{SPEECH_LABEL[rec.speech_flag]}</Badge></Tooltip>}
            {rec.quality_flag && rec.quality_flag !== 'ok' && <Tooltip label={rec.quality_reason || QUALITY_LABEL[rec.quality_flag]} multiline maw={420}><Badge variant="light" color={rec.quality_flag === 'no_audio' ? 'red' : 'orange'}>{QUALITY_LABEL[rec.quality_flag]}</Badge></Tooltip>}
            <LineTypeBadge type={rec.line_type} />
            {rec.line_name && <Text size="sm">{rec.line_name}</Text>}
            {activeHolds.length > 0 && <Badge color="orange" leftSection={<IconLock size={12} />}>Legal hold</Badge>}
            {rec.status === 'purged' && <Badge color="gray">Purged {date(rec.purged_at)}</Badge>}
            {rec.integrity_status === 'ok' && <Tooltip label={`Verified ${dateTime(rec.integrity_checked_at)}`}><Badge color="green" variant="light" leftSection={<IconShieldCheck size={12} />}>Integrity OK</Badge></Tooltip>}
            {rec.integrity_status === 'failed' && <Badge color="red">Integrity FAILED</Badge>}
          </Group>
        </div>
        {archived && (
          <Group gap="xs">
            {has('recordings.review') && (
              <Button variant={reviewedByMe ? 'filled' : 'default'} color={reviewedByMe ? 'green' : undefined} loading={review.isPending}
                leftSection={<IconChecks size={16} />} onClick={() => review.mutate(!reviewedByMe)} aria-pressed={reviewedByMe}>
                {reviewedByMe ? 'Reviewed' : 'Mark reviewed'}
              </Button>
            )}
            {has('recordings.download') && hasAudio && (
              <Button variant="default" component="a" href={`/api/recordings/${rec.id}/download`} leftSection={<IconDownload size={16} />}
                onClick={() => setTimeout(() => qc.invalidateQueries({ queryKey: ['recording-audit', id] }), 1500)}>Download</Button>
            )}
            {has('exports.create') && <Button leftSection={<IconFileExport size={16} />} onClick={() => setExportOpen(true)}>Export</Button>}
            {has('holds.manage') && <Button color="orange" variant="light" leftSection={<IconGavel size={16} />} onClick={() => setHoldOpen(true)}>Legal hold</Button>}
          </Group>
        )}
      </Group>

      {archived && !has('recordings.replay') && (
        <Alert color="gray" mb="md">You can see this {isChat ? 'chat' : 'call'}'s details but your access does not include {isChat ? 'reading chats' : 'playing recordings'} in {rec.org_unit_name}.</Alert>
      )}
      {archived && has('recordings.replay') && hasAudio && (
        <Card withBorder mb="md"><Player ref={player} recordingId={rec.id} onTime={setNow} /></Card>
      )}
      {archived && isChat && has('recordings.replay') && (
        <Card withBorder mb="md"><ChatView messages={rec.messages} files={rec.files} canDownload={has('recordings.download')} recordingId={rec.id} /></Card>
      )}
      {rec.status === 'purged' && <Alert color="gray" mb="md">The {isChat ? 'messages were' : 'audio was'} deleted at the end of its retention period on {dateTime(rec.purged_at)}. The metadata below is kept as a record.</Alert>}
      {rec.quality_reason && <Alert color={rec.quality_flag === 'no_audio' ? 'red' : 'orange'} variant="light" mb="md" title={QUALITY_LABEL[rec.quality_flag || ''] || 'Audio'}>{rec.quality_reason}</Alert>}

      <Grid>
        <Grid.Col span={{ base: 12, lg: 7 }}>
          <Card withBorder h="100%">
            <Tabs defaultValue={has('recordings.transcript') && (rec.call?.transcript || rec.transcript).length ? 'transcript' : 'details'}>
              <Tabs.List mb="sm">
                {has('recordings.transcript') && <Tabs.Tab value="transcript">Transcript</Tabs.Tab>}
                <Tabs.Tab value="details">Details</Tabs.Tab>
                {rec.participants.length > 0 && <Tabs.Tab value="participants">Participants ({rec.participants.length})</Tabs.Tab>}
                <Tabs.Tab value="archive">Archive & integrity</Tabs.Tab>
                {can('audit.view') && <Tabs.Tab value="audit">Access history</Tabs.Tab>}
              </Tabs.List>
              <Tabs.Panel value="transcript">
                {rec.transcript_engine && (rec.call?.transcript || rec.transcript).length > 0 && (
                  <Group gap={6} mb="xs">
                    <Text size="xs" c="dimmed">Transcribed by {rec.transcript_engine.name || rec.transcript_engine.provider}{rec.transcript_engine.node ? ` on ${rec.transcript_engine.node}` : ''}</Text>
                    <Tooltip label={rec.transcript_engine.location === 'cloud' ? 'The call audio was sent to this cloud provider to be transcribed' : 'Transcribed on your own servers; the audio did not leave your network'}>
                      <Badge size="xs" variant="light" color={rec.transcript_engine.location === 'cloud' ? 'orange' : 'gray'}>{rec.transcript_engine.location === 'cloud' ? 'Cloud' : 'Local'}</Badge>
                    </Tooltip>
                  </Group>
                )}
                {(rec.call?.transcript || rec.transcript).length === 0 ? <Text c="dimmed" size="sm">No transcript for this recording.</Text> : (
                  <ScrollArea h={420}>
                    <Stack gap={2}>
                      {(rec.call?.transcript || rec.transcript).map((s, i) => (
                        <UnstyledButton key={i} className="transcript-seg" data-active={now * 1000 >= s.start_ms && now * 1000 < s.end_ms}
                          aria-current={now * 1000 >= s.start_ms && now * 1000 < s.end_ms ? 'true' : undefined}
                          onClick={() => player.current?.seek(s.start_ms / 1000)} disabled={!archived}>
                          <Group gap="xs" wrap="nowrap" align="flex-start">
                            <Text size="xs" c="dimmed" className="mono" w={44}>{duration(s.start_ms)}</Text>
                            <Text size="sm" fw={600} c={s.stream_label === '1' ? 'indigo' : 'teal'} w={150} truncate>{s.speaker}</Text>
                            <Text size="sm" style={{ flex: 1 }}>{s.text}</Text>
                          </Group>
                        </UnstyledButton>
                      ))}
                    </Stack>
                  </ScrollArea>
                )}
              </Tabs.Panel>
              <Tabs.Panel value="details">
                <Section title="Call" first />
                <Table>
                  <Table.Tbody>
                    {rec.channel && <Field label="Channel">{CHANNEL_LABEL[rec.channel] || rec.channel}</Field>}
                    {rec.subject && <Field label="Subject">{rec.subject}</Field>}
                    {/* the three clocks: UTC, the site's clock when it was archived, and the viewer's own */}
                    <Field label={isChat ? 'First – last message' : 'Start – end'}>
                      <Stack gap={2}>
                        <Text size="sm">{utcTime(rec.start_time)} – {!rec.end_time ? '—' : utcTime(rec.end_time).slice(0, 11) === utcTime(rec.start_time).slice(0, 11) ? utcTime(rec.end_time).slice(12) : utcTime(rec.end_time)}</Text>
                        <Text size="xs" c="dimmed">{rec.site_unit_id ? 'Archived site' : 'Archive default'}: {recordedTime(rec.start_time, rec.time_zone, rec.recorded_local_start)} – {recordedTime(rec.end_time, rec.time_zone, rec.recorded_local_end)}</Text>
                        <Text size="xs" c="dimmed">{session?.viewerTimeZone?.source === 'site' ? `Your site (${session.viewerTimeZone.siteName})` : 'Your time (console default)'}: {dateTimeIn(rec.start_time, session?.viewerTimeZone?.zone)} – {dateTimeIn(rec.end_time, session?.viewerTimeZone?.zone)}</Text>
                      </Stack>
                    </Field>
                    {!isChat && <Field label="Duration">{duration(rec.call?.durationMs ?? rec.duration_ms)}</Field>}
                    <Field label="Direction">{rec.direction}</Field>
                    <Field label="Trader">{rec.trader_name
                      ? <Anchor component={Link} to={`/organisation/traders/${rec.trader_id}`} size="sm">{rec.trader_name} ({rec.trader_login})</Anchor>
                      : rec.local_party}</Field>
                    <Field label="Counterparty">{rec.counterparty}</Field>
                    <Field label="Local party">{local?.participant_name || rec.local_party}{local?.participant_aor && <Text size="xs" c="dimmed" className="mono">{local.participant_aor}</Text>}</Field>
                    <Field label="Remote party">{remote?.participant_name || rec.remote_party}{remote?.participant_aor && <Text size="xs" c="dimmed" className="mono">{remote.participant_aor}</Text>}</Field>
                    <Field label="CLI"><span className="mono">{String(rec.call_meta?.source_caller_id || '—')}</span></Field>
                    <Field label="Number dialled"><span className="mono">{String(rec.call_meta?.destination_caller_id || '—')}</span></Field>
                    {rec.call_meta?.bt_user_id != null && <Field label="Turret user / turret">{[rec.call_meta.bt_user_id, rec.call_meta.bt_turret_id].filter(Boolean).map(String).join(' · ') || '—'}</Field>}
                    {rec.call_meta?.bt_call_types != null && <Field label="Call type (BT)">{String(rec.call_meta.bt_call_types)}{rec.call_meta.bt_mode === 'mixed' ? ` · mixed, ${String(rec.call_meta.bt_sessions)} call(s)` : ''}</Field>}
                    <Field label="Line">{rec.line_name ? <Group gap={6}><LineTypeBadge type={rec.line_type} /><span>{rec.line_name}</span></Group> : '—'}</Field>
                    <Field label="Organisation">{rec.org_path.join(' › ')}{rec.site_name && <Text size="xs" c="dimmed">Site: {rec.site_name}{rec.time_zone ? ` · ${rec.time_zone}` : ''}</Text>}</Field>
                    <Field label="Source">{rec.integration_name || '—'}</Field>
                    <Field label="Metadata">{rec.channel === 'bt_vrcommand' ? 'From the turret (IPTrade recorder API)' : rec.metadata_status === 'siprec_only' ? 'SIPREC only — no call metadata matched yet' : rec.metadata_status === 'source' ? 'From the call source (CUCM Built-in-Bridge)' : 'Enriched'}</Field>
                    <Field label="Call reference"><span className="mono">{rec.call_ref}</span></Field>
                  </Table.Tbody>
                </Table>
                {hasAudio && (rec.quality || rec.end_reason) && <>
                  <Section title="Audio" />
                  <Table>
                    <Table.Tbody>
                      {rec.quality && <Field label="Quality">{rec.quality_reason || `${QUALITY_LABEL[rec.quality.flag] || rec.quality.flag} — ${rec.quality.coveragePct}% of the expected audio received`}</Field>}
                      {rec.quality?.speech && <Field label="Speech">{SPEECH_LABEL[rec.quality.speech.flag]} — {rec.quality.speech.streams.map((s) => `${s.role === 'local' ? 'TX' : s.role === 'remote' ? 'RX' : `stream ${s.label}`}: ${s.speech ? `${(s.speechMs / 1000).toFixed(0)} s of speech` : 'none'}${s.toneMs > 1000 ? `, ${(s.toneMs / 1000).toFixed(0)} s of tone` : ''}${s.levelWarning ? ` (${s.levelWarning})` : ''}`).join(' · ')}{rec.quality.speech.engine ? ` · by ${rec.quality.speech.engine === 'silero' ? 'Silero VAD' : 'energy detection'}` : ''}{rec.quality.speech.note ? ` (${rec.quality.speech.note})` : ''}</Field>}
                      {rec.quality?.speech?.conversation && <Field label="Conversation">{rec.quality.speech.conversation.silencePct}% silence · {rec.quality.speech.conversation.crosstalkPct}% crosstalk · longest silence {rec.quality.speech.conversation.longestSilenceSec} s</Field>}
                      {rec.end_reason && <Field label="Recording ended">{rec.end_reason_text || rec.end_reason}</Field>}
                    </Table.Tbody>
                  </Table>
                </>}
                {rec.split && (
                  <Alert color="gray" variant="light" mt="md" title={`Part ${rec.split.part} of a long call`}>
                    <Text size="sm">This line stayed open, so it is recorded in parts{rec.split.every ? ` of ${rec.split.every} minutes` : ''}. The recording before and after this one continue it without a gap.</Text>
                    <Group gap="md" mt={4}>
                      {rec.split.prev ? <Anchor component={Link} to={`/recordings/${rec.split.prev.id}`} size="sm">← Part {rec.split.part - 1} ({dateTime(rec.split.prev.start_time)})</Anchor> : <Text size="sm" c="dimmed">First part</Text>}
                      {rec.split.next ? <Anchor component={Link} to={`/recordings/${rec.split.next.id}`} size="sm">Part {rec.split.part + 1} ({dateTime(rec.split.next.start_time)}) →</Anchor> : <Text size="sm" c="dimmed">{rec.end_reason === 'split' ? 'Next part not archived yet' : 'Last part'}</Text>}
                    </Group>
                  </Alert>
                )}
                {rec.call && (
                  <Alert color="blue" variant="light" mt="md" title={`One call, archived in ${rec.call.parts.length} parts`}>
                    <Text size="sm">The call moved between loggers while it was recorded. Search, replay, download and export treat it as one call
                      ({duration(rec.call.durationMs)}, {dateTime(rec.call.startTime)} – {dateTime(rec.call.endTime)}); each part stays archived as it was captured.
                      {rec.call.hidden > 0 ? ` ${rec.call.hidden} part(s) are filed where you cannot see them, so only this part plays.` : ''}</Text>
                    {rec.call.parts.map((p) => (
                      <Text key={p.id} size="sm">{p.id === rec.id ? <b>Part {p.index} (this page)</b> : <Anchor component={Link} to={`/recordings/${p.id}`}>Part {p.index}</Anchor>}
                        {' '}· from {duration(p.offsetMs)} · {duration(p.duration_ms)}{p.recorder_name ? ` · ${p.recorder_name}` : ''}{p.end_reason ? ` · ended: ${p.end_reason}` : ''}</Text>
                    ))}
                  </Alert>
                )}
                {!rec.call && !rec.split && (rec.segments || []).length > 0 && <Alert color="blue" variant="light" mt="md" title="This call was recorded in more than one segment">
                  <Text size="sm">{rec.call_meta?.segment ? `This segment ${rec.call_meta.segment}. ` : ''}Other segments of the same call:</Text>
                  {(rec.segments || []).map((g) => <Text key={g.id} size="sm"><Anchor component={Link} to={`/recordings/${g.id}`}>{dateTime(g.start_time)}</Anchor> · {duration(g.duration_ms)}{g.segment ? ` · ${g.segment}` : ''}{g.end_reason ? ` · ended: ${g.end_reason}` : ''}</Text>)}
                </Alert>}
                {(rec.custom_fields_list || []).length > 0 && <>
                  <Section title="Custom fields" />
                  <Table>
                    <Table.Tbody>
                      {(rec.custom_fields_list || []).map((c) => (
                        <Table.Tr key={c.key}>
                          <Table.Td w="38%"><Text size="sm">{c.label}</Text><Text size="xs" c="dimmed" className="mono">{c.key}</Text></Table.Td>
                          <Table.Td><Text size="sm">{c.value}</Text>{c.from && <Text size="xs" c="dimmed">from {c.from}</Text>}</Table.Td>
                        </Table.Tr>
                      ))}
                    </Table.Tbody>
                  </Table>
                </>}
                <Button variant="subtle" size="compact-sm" color="gray" mt="lg" onClick={toggleTech} aria-expanded={tech}
                  leftSection={tech ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}>Technical details</Button>
                <Collapse in={tech}>
                  <Table mt="xs">
                    <Table.Tbody>
                      {hasAudio && <Field label="Codec captured">{capturedCodec(rec)}</Field>}
                      {hasAudio && <Field label="Archive codec">{archiveCodec(rec)}</Field>}
                      <Field label="Router">{rec.router_name || (rec.router_hops && rec.router_hops.length ? rec.router_hops.join(', ') : null) || (
                        <Group gap={4}>None<Tooltip multiline maw={320} label={rec.channel === 'bt_vrcommand' ? 'The turret opened its control session on this logger, and the audio came straight here.' : 'Sent straight to the logger, or recorded before routers were noted.'}>
                          <IconInfoCircle size={14} style={{ opacity: 0.6 }} aria-label="Why there is no router" /></Tooltip></Group>)}</Field>
                      <Field label="Logger">{rec.recorder_name || '—'}</Field>
                      <Field label="Person matched by">{rec.trader_match}</Field>
                      <Field label="SIP Call-ID"><span className="mono">{rec.sip_call_id}</span></Field>
                      {rec.source_ref && <Field label="Platform ID"><span className="mono">{rec.source_ref}</span></Field>}
                      <Field label="Recording ID"><span className="mono">{rec.uuid}</span></Field>
                    </Table.Tbody>
                  </Table>
                  {rec.quality && rec.quality.streams.length > 0 && <>
                    <Title order={6} mt="md" mb="xs">Audio received per stream</Title>
                    <Text size="xs" c="dimmed" mb="xs">Coverage is packets received against one packet every 20 ms for the length of the call, excluding hold. Lost in transit is a gap in the RTP sequence, not a quiet end.</Text>
                    <Table.ScrollContainer minWidth={500}>
                      <Table>
                        <Table.Thead><Table.Tr><Table.Th>Stream</Table.Th><Table.Th>Packets received</Table.Th><Table.Th>Coverage</Table.Th><Table.Th>Audio started</Table.Th><Table.Th>Lost in transit</Table.Th></Table.Tr></Table.Thead>
                        <Table.Tbody>
                          {rec.quality.streams.map((q) => (
                            <Table.Tr key={q.label}>
                              <Table.Td>{q.label}</Table.Td>
                              <Table.Td>{q.received} of {q.expected}</Table.Td>
                              <Table.Td><Text size="sm" c={q.coveragePct < 90 ? 'orange' : undefined}>{q.coveragePct}%</Text></Table.Td>
                              <Table.Td>{q.lateStartMs == null ? 'never' : `${(q.lateStartMs / 1000).toFixed(1)} s after the stream joined`}</Table.Td>
                              <Table.Td>{q.lost}{q.rejected ? ` · ${q.rejected} rejected from another source` : ''}</Table.Td>
                            </Table.Tr>
                          ))}
                        </Table.Tbody>
                      </Table>
                    </Table.ScrollContainer>
                  </>}
                  {rec.call_meta !== undefined && <><Title order={6} mt="md" mb="xs">Call metadata (as received)</Title><CallMetadata meta={rec.call_meta} /></>}
                </Collapse>
              </Tabs.Panel>
              <Tabs.Panel value="participants">
                <Table>
                  <Table.Thead><Table.Tr><Table.Th>Name</Table.Th><Table.Th>Identity</Table.Th><Table.Th>Person</Table.Th><Table.Th>Side</Table.Th></Table.Tr></Table.Thead>
                  <Table.Tbody>
                    {rec.participants.map((p) => (
                      <Table.Tr key={`${p.kind}:${p.value}`}>
                        <Table.Td><Text size="sm">{p.display_name || '—'}</Text></Table.Td>
                        <Table.Td><Text size="xs" c="dimmed">{p.kind}</Text><Text size="sm" className="mono">{p.value}</Text></Table.Td>
                        <Table.Td>{p.trader_id ? <Anchor component={Link} to={`/organisation/traders/${p.trader_id}`} size="sm">{p.trader_name}</Anchor> : <Text size="sm" c="dimmed">not mapped</Text>}</Table.Td>
                        <Table.Td><Text size="sm">{p.internal === true ? 'internal' : p.internal === false ? 'external' : '—'}</Text></Table.Td>
                      </Table.Tr>
                    ))}
                  </Table.Tbody>
                </Table>
              </Tabs.Panel>
              <Tabs.Panel value="archive">
                {archived && can('archive.view') && (
                  <Group justify="space-between" mb="xs">
                    <Text size="sm" c="dimmed">{rec.integrity_checked_at ? `Last verified ${dateTime(rec.integrity_checked_at)}: ${rec.integrity_status}` : 'Not verified yet'}</Text>
                    <Button size="xs" variant="default" loading={verify.isPending} leftSection={<IconShieldCheck size={14} />} onClick={() => verify.mutate()}>Verify integrity now</Button>
                  </Group>
                )}
                <Table>
                  <Table.Tbody>
                    <Field label="Status">{rec.status}</Field>
                    <Field label="Archived">{dateTime(rec.archived_at)}</Field>
                    <Field label="Retention">{rec.retention_days} days — until {date(rec.retention_until)}{activeHolds.length > 0 && ' (extended by legal hold)'}</Field>
                    <Field label="Archive size">{bytes(rec.archive_bytes)}</Field>
                    {rec.archive_root && <Field label="Archive folder"><Text className="mono" size="xs" style={{ wordBreak: 'break-all' }}>{`${rec.archive_root}${rec.archive_root.includes('\\') ? '\\' : '/'}${rec.archive_key.split('/').join(rec.archive_root.includes('\\') ? '\\' : '/')}`}</Text></Field>}
                    <Field label="Archive key"><span className="mono">{rec.archive_key}</span></Field>
                    <Field label="Location (site)">{rec.site_name ? `${rec.site_name}${rec.time_zone ? ` · ${rec.time_zone}` : ''}` : 'no site'}</Field>
                    {rec.manifest_key && <Field label="Manifest"><span className="mono">{rec.manifest_key.slice(rec.archive_key.length + 1)}</span></Field>}
                    <Field label="Manifest SHA-256"><Code>{rec.manifest_sha256}</Code></Field>
                    <Field label="Last verified">{rec.integrity_checked_at ? `${dateTime(rec.integrity_checked_at)} — ${rec.integrity_status}` : 'never'}</Field>
                    {rec.archive_format && <Field label="Archived as">{ARCHIVE_FORMAT_LABEL[rec.archive_format] || rec.archive_format}</Field>}
                    {hasAudio && <Field label="Codec captured">{capturedCodec(rec)}</Field>}
                    {hasAudio && <Field label="Archive codec">{archiveCodec(rec)}</Field>}
                  </Table.Tbody>
                </Table>
                {hasAudio && <Title order={6} mt="md" mb="xs">Audio streams</Title>}
                {hasAudio && <Table.ScrollContainer minWidth={500}>
                  <Table>
                    <Table.Thead><Table.Tr><Table.Th>Stream</Table.Th><Table.Th>File</Table.Th><Table.Th>Party</Table.Th><Table.Th>Format</Table.Th><Table.Th>Length</Table.Th><Table.Th>SHA-256</Table.Th></Table.Tr></Table.Thead>
                    <Table.Tbody>
                      {rec.streams.map((s) => (
                        <Table.Tr key={s.id}>
                          <Table.Td>{s.label} ({s.role})</Table.Td>
                          <Table.Td><Text className="mono" size="xs" style={{ wordBreak: 'break-all' }}>{s.file_key ? s.file_key.slice(rec.archive_key.length + 1) : '—'}</Text></Table.Td>
                          <Table.Td>{s.participant_name}</Table.Td>
                          <Table.Td>{CODEC_LABEL[s.codec || 'pcm_s16le'] || s.codec}</Table.Td>
                          <Table.Td>{duration(s.duration_ms)} · {bytes(s.size_bytes)}</Table.Td>
                          <Table.Td><Text className="mono" size="xs" style={{ wordBreak: 'break-all' }}>{s.sha256}</Text></Table.Td>
                        </Table.Tr>
                      ))}
                    </Table.Tbody>
                  </Table>
                </Table.ScrollContainer>}
                {rec.files.length > 0 && (
                  <>
                    <Title order={6} mt="md" mb="xs">{isChat ? 'Archived deliveries and attachments' : 'Platform originals'}</Title>
                    <Table.ScrollContainer minWidth={500}>
                      <Table>
                        <Table.Thead><Table.Tr><Table.Th>File</Table.Th><Table.Th>Kind</Table.Th><Table.Th>Size</Table.Th><Table.Th>SHA-256</Table.Th></Table.Tr></Table.Thead>
                        <Table.Tbody>
                          {rec.files.map((f) => (
                            <Table.Tr key={f.id}>
                              <Table.Td>{has('recordings.download') && archived
                                ? <Anchor size="sm" href={`/api/recordings/${rec.id}/files/${f.id}`}>{f.file_name || f.label}</Anchor>
                                : <Text size="sm">{f.file_name || f.label}</Text>}</Table.Td>
                              <Table.Td><Text size="sm">{f.kind === 'chat' ? 'chat batch' : f.kind}</Text></Table.Td>
                              <Table.Td><Text size="sm">{bytes(f.size_bytes)}</Text></Table.Td>
                              <Table.Td><Text className="mono" size="xs" style={{ wordBreak: 'break-all' }}>{f.sha256}</Text></Table.Td>
                            </Table.Tr>
                          ))}
                        </Table.Tbody>
                      </Table>
                    </Table.ScrollContainer>
                  </>
                )}
              </Tabs.Panel>
              <Tabs.Panel value="audit">
                <ScrollArea h={420}>
                  <Table>
                    <Table.Tbody>
                      {(auditQ.data?.entries || []).map((e) => (
                        <Table.Tr key={e.id}>
                          <Table.Td w={170}><Text size="xs">{dateTime(e.at)}</Text></Table.Td>
                          <Table.Td w={110}><Text size="xs">{e.username}</Text></Table.Td>
                          <Table.Td><Text size="xs" className="mono">{e.action}</Text></Table.Td>
                          <Table.Td><Text size="xs" c="dimmed">{e.ip}</Text></Table.Td>
                        </Table.Tr>
                      ))}
                    </Table.Tbody>
                  </Table>
                </ScrollArea>
              </Tabs.Panel>
            </Tabs>
          </Card>
        </Grid.Col>
        <Grid.Col span={{ base: 12, lg: 5 }}>
          <Stack>
            <Card withBorder>
              <Title order={5} mb="xs">Notes</Title>
              <Textarea autosize minRows={3} value={notes ?? ''} onChange={(e) => setNotes(e.currentTarget.value)} readOnly={!has('recordings.review')}
                placeholder={has('recordings.review') ? 'Add a review note (searchable, audited)' : ''} />
              {has('recordings.review') && (
                <Group justify="flex-end" mt="xs">
                  <Button size="xs" onClick={() => saveNotes.mutate()} loading={saveNotes.isPending} disabled={(notes ?? '') === (rec.notes || '')}>Save notes</Button>
                </Group>
              )}
            </Card>
            <Card withBorder>
              <Title order={5} mb="xs">Reviews</Title>
              {rec.reviews.length === 0 ? <Text size="sm" c="dimmed">Not reviewed yet.</Text> : (
                <Stack gap={4}>
                  {rec.reviews.map((r) => <Text key={r.user_id} size="sm">{r.display_name} — {dateTime(r.reviewed_at)}</Text>)}
                </Stack>
              )}
            </Card>
            <Card withBorder>
              <Title order={5} mb="xs">Legal holds</Title>
              {rec.holds.length === 0 ? <Text size="sm" c="dimmed">Not on any hold.</Text> : (
                <Stack gap={6}>
                  {rec.holds.map((h) => (
                    <Group key={h.id} justify="space-between">
                      <Anchor component={Link} to={`/holds/${h.id}`} size="sm">{h.name}{h.case_ref ? ` (${h.case_ref})` : ''}</Anchor>
                      <Badge size="sm" color={h.status === 'active' ? 'orange' : 'gray'}>{h.status}</Badge>
                    </Group>
                  ))}
                </Stack>
              )}
            </Card>
            <Card withBorder>
              <Title order={5} mb="xs">Call metadata</Title>
              {rec.enrichments.length === 0 ? (
                <Text size="sm" c="dimmed">{rec.channel === 'bt_vrcommand' ? 'Supplied by the turret (IPTrade recorder API).' : rec.metadata_status === 'siprec_only' ? 'No WBA call matched yet. It is enriched automatically if matching metadata arrives.' : rec.metadata_status === 'source' ? 'Supplied by CUCM with the call (Cisco Built-in-Bridge).' : 'Supplied when the call was archived.'}</Text>
              ) : rec.enrichments.map((e, i) => (
                <Stack key={i} gap={4}>
                  <Text size="sm">From <b>{e.integration_name}</b>, matched by <Badge size="xs" variant="light">{e.match_rule}</Badge> on {dateTime(e.created_at)}</Text>
                  <Text size="xs" c="dimmed" className="mono">call_ref {e.call_ref}{e.login ? ` · login ${e.login}` : ''}{e.turret ? ` · turret ${e.turret}` : ''}{e.local_extension ? ` · ${e.local_extension} → ${e.remote_extension || '?'}` : ''}</Text>
                  {e.states && e.states.length > 0 && (
                    <Text size="xs" c="dimmed">{e.states.map((x) => `${new Date(x.at).toLocaleTimeString()} ${x.state}`).join(' → ')}</Text>
                  )}
                </Stack>
              ))}
            </Card>
          </Stack>
        </Grid.Col>
      </Grid>
      <ExportModal ids={[rec.id]} opened={exportOpen} onClose={() => setExportOpen(false)} />
      <HoldModal ids={[rec.id]} opened={holdOpen} onClose={() => setHoldOpen(false)} />
    </>
  );
}
