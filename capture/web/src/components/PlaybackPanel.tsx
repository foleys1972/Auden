import { ActionIcon, Alert, Badge, Button, Card, Group, Loader, ScrollArea, Stack, Text, Tooltip, UnstyledButton } from '@mantine/core';
import { IconChevronLeft, IconChevronRight, IconExternalLink, IconLock, IconX } from '@tabler/icons-react';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import type { RecordingDetail } from '../types';
import { dateTime, duration } from '../format';
import { LineTypeBadge } from './common';
import { Player, type PlayerHandle } from './Player';

/**
 * Docked replay panel for the search results: plays the selected call without leaving the list.
 * Keyboard (when focus is not in a field): Space play/pause, ← → 5 s, [ ] previous/next transcript line, N / P next/previous result, Esc close.
 */
export function PlaybackPanel({ recordingId, onClose, onPrev, onNext, position }: {
  recordingId: number;
  onClose: () => void;
  onPrev: (() => void) | null;
  onNext: (() => void) | null;
  position: string | null;
}) {
  const player = useRef<PlayerHandle>(null);
  const [now, setNow] = useState(0);
  const { data: rec, isLoading, error } = useQuery({
    queryKey: ['recording', recordingId],
    queryFn: () => api.get<RecordingDetail>(`/api/recordings/${recordingId}`),
  });

  useEffect(() => { setNow(0); }, [recordingId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (e.ctrlKey || e.metaKey || e.altKey || t.closest('input, textarea, select, [contenteditable="true"], [role="dialog"]')) return;
      if (e.key === ' ' && !t.closest('button, a')) { e.preventDefault(); player.current?.playPause(); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); player.current?.skip(-5); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); player.current?.skip(5); }
      else if (e.key === ']' || e.key === '[') {
        const segs = rec && rec.permissions.includes('recordings.transcript') ? (rec.call?.transcript || rec.transcript) : [];
        const at = (player.current?.time() ?? 0) * 1000;
        const s = e.key === ']' ? segs.find((x) => x.start_ms > at + 250) : [...segs].reverse().find((x) => x.start_ms < at - 1000);
        if (s || e.key === '[') player.current?.seek(s ? s.start_ms / 1000 : 0);
      }
      else if ((e.key === 'n' || e.key === 'N') && onNext) onNext();
      else if ((e.key === 'p' || e.key === 'P') && onPrev) onPrev();
      else if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onNext, onPrev, onClose, rec]);

  const canPlay = !!rec && rec.status === 'archived' && rec.permissions.includes('recordings.replay');
  const canTranscript = !!rec && rec.permissions.includes('recordings.transcript');
  const ms = now * 1000;

  return (
    <Card withBorder shadow="md" className="playback-dock" role="region" aria-label="Playback">
      <Group justify="space-between" wrap="nowrap" mb="xs" align="flex-start">
        <div style={{ minWidth: 0 }}>
          {rec ? (
            <>
              <Group gap="xs" wrap="nowrap">
                <Text fw={600} truncate>{rec.trader_name || rec.local_party || 'Recording'}</Text>
                <Text c="dimmed" truncate>↔ {rec.counterparty || rec.remote_party || 'unknown'}</Text>
              </Group>
              <Group gap="xs">
                <Text size="xs" c="dimmed">{dateTime(rec.start_time)} · {duration(rec.duration_ms)}</Text>
                <LineTypeBadge type={rec.line_type} />
                {rec.line_name && <Text size="xs">{rec.line_name}</Text>}
                {rec.holds.some((h) => h.status === 'active') && <Badge size="xs" color="orange" leftSection={<IconLock size={10} />}>Legal hold</Badge>}
              </Group>
            </>
          ) : <Text size="sm" c="dimmed">Loading…</Text>}
        </div>
        <Group gap={4} wrap="nowrap">
          {position && <Text size="xs" c="dimmed" mr={4}>{position}</Text>}
          <Tooltip label="Previous result (P)"><ActionIcon variant="default" onClick={onPrev ?? undefined} disabled={!onPrev} aria-label="Previous result"><IconChevronLeft size={16} /></ActionIcon></Tooltip>
          <Tooltip label="Next result (N)"><ActionIcon variant="default" onClick={onNext ?? undefined} disabled={!onNext} aria-label="Next result"><IconChevronRight size={16} /></ActionIcon></Tooltip>
          <Button size="xs" variant="light" component={Link} to={`/recordings/${recordingId}`} leftSection={<IconExternalLink size={14} />} ml={4}>Open details</Button>
          <Tooltip label="Close (Esc)"><ActionIcon variant="subtle" color="gray" onClick={onClose} aria-label="Close player"><IconX size={16} /></ActionIcon></Tooltip>
        </Group>
      </Group>

      {isLoading && <Group justify="center" py="md"><Loader size="sm" /></Group>}
      {error && <Alert color="red">{(error as Error).message}</Alert>}
      {rec && rec.status === 'purged' && <Alert color="gray">The audio was deleted at the end of its retention period on {dateTime(rec.purged_at)}.</Alert>}
      {rec && rec.status === 'archived' && !canPlay && (
        <Alert color="gray">Your access does not include playing recordings in {rec.org_unit_name}.</Alert>
      )}
      {canPlay && (
        <Stack gap="xs">
          <Player key={recordingId} ref={player} recordingId={recordingId} onTime={setNow} autoPlay />
          {canTranscript && (rec!.call?.transcript || rec!.transcript).length > 0 && (
            <ScrollArea h={120} type="auto">
              <Stack gap={0}>
                {(rec!.call?.transcript || rec!.transcript).map((s, i) => {
                  const active = ms >= s.start_ms && ms < s.end_ms;
                  return (
                    <UnstyledButton key={i} className="transcript-seg" data-active={active} aria-current={active ? 'true' : undefined}
                      onClick={() => player.current?.seek(s.start_ms / 1000)}>
                      <Group gap="xs" wrap="nowrap" align="flex-start">
                        <Text size="xs" c="dimmed" className="mono" w={44}>{duration(s.start_ms)}</Text>
                        <Text size="xs" fw={600} c={s.stream_label === '1' ? 'indigo' : 'teal'} w={130} truncate>{s.speaker}</Text>
                        <Text size="xs" style={{ flex: 1 }}>{s.text}</Text>
                      </Group>
                    </UnstyledButton>
                  );
                })}
              </Stack>
            </ScrollArea>
          )}
        </Stack>
      )}
    </Card>
  );
}
