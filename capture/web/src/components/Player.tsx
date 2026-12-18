import { ActionIcon, Alert, Group, Loader, SegmentedControl, Select, Stack, Text, Tooltip } from '@mantine/core';
import { IconPlayerPause, IconPlayerPlay, IconRewindBackward5, IconRewindForward5 } from '@tabler/icons-react';
import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import WaveSurfer from 'wavesurfer.js';
import { api } from '../api';
import { duration } from '../format';

export interface PlayerHandle {
  seek: (sec: number) => void;
  playPause: () => void;
  skip: (sec: number) => void;
  time: () => number;
}

type Mode = 'stereo' | 'local' | 'remote';

/** A call moved between loggers plays as one call; its parts, on the call's timeline. */
export interface CallPart { id: number; uuid: string; index: number; offsetMs: number; durationMs: number; recorder: string | null; segment: string | null; endReason: string | null }

/**
 * Stereo replay (left = local party, right = remote party) with a split waveform.
 * "Local only" / "Remote only" route one channel to both ears through Web Audio.
 */
export const Player = forwardRef<PlayerHandle, { recordingId: number; onTime?: (sec: number) => void; autoPlay?: boolean }>(({ recordingId, onTime, autoPlay }, ref) => {
  const container = useRef<HTMLDivElement>(null);
  const ws = useRef<WaveSurfer | null>(null);
  const graph = useRef<{ ctx: AudioContext; gains: GainNode[] } | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [error, setError] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [total, setTotal] = useState(0);
  const [mode, setMode] = useState<Mode>('stereo');
  const [mixed, setMixed] = useState(false); // archived as a mono mix: the sides can't be separated
  const [rate, setRate] = useState('1');
  const [parts, setParts] = useState<CallPart[] | null>(null);
  const [openedAtMs, setOpenedAtMs] = useState(0);

  useImperativeHandle(ref, () => ({
    seek: (sec) => { ws.current?.setTime(Math.max(0, sec)); ws.current?.play(); },
    playPause: () => { ws.current?.playPause(); },
    skip: (sec) => { ws.current?.skip(sec); },
    time: () => ws.current?.getCurrentTime() ?? 0,
  }), []);

  useEffect(() => {
    let cancelled = false;
    const instance = WaveSurfer.create({
      container: container.current!,
      height: 56,
      normalize: true,
      cursorColor: 'var(--mantine-color-red-6)',
      splitChannels: [
        { waveColor: '#748ffc', progressColor: '#364fc7' },
        { waveColor: '#63e6be', progressColor: '#087f5b' },
      ],
    });
    ws.current = instance;
    instance.on('ready', (d) => {
      setTotal(d);
      setState('ready');
      if (autoPlay) instance.play().catch(() => { /* browser blocked autoplay: the Play button still works */ });
    });
    instance.on('timeupdate', (t) => { setTime(t); onTime?.(t); });
    instance.on('play', () => setPlaying(true));
    instance.on('pause', () => setPlaying(false));
    instance.on('finish', () => setPlaying(false));
    // the replay request is audited and returns a short-lived link bound to this user
    const openLink = () => api.post<{ url: string; peaks?: string; sides?: 'separate' | 'mixed'; call?: { parts: CallPart[]; startAtMs: number } }>(`/api/recordings/${recordingId}/replay`);

    // The audio streams from the link (the browser fetches ranges as it plays and seeks), so a long call starts at
    // once instead of downloading whole. If the link expires during a long review, a fresh one picks up where it was.
    let started = false;
    let relinked = false;
    instance.on('error', (e) => {
      if (cancelled) return;
      if (started && !relinked) {
        relinked = true;
        const media = instance.getMediaElement();
        const at = media.currentTime;
        const wasPlaying = !media.paused;
        openLink().then(({ url }) => {
          if (cancelled) return;
          media.src = url;
          media.addEventListener('loadedmetadata', () => { media.currentTime = at; if (wasPlaying) media.play().catch(() => {}); }, { once: true });
        }).catch((err) => { setError((err as Error).message); setState('error'); });
        return;
      }
      setError(e instanceof Error ? e.message : 'The audio could not be loaded. Reopen the recording to try again.'); setState('error');
    });
    instance.on('ready', () => { started = true; relinked = false; });

    (async () => {
      try {
        const { url, peaks, sides, call } = await openLink();
        if (cancelled) return;
        setMixed(sides === 'mixed'); setParts(call ? call.parts : null); setOpenedAtMs(call ? call.startAtMs : 0);
        // the waveform comes precomputed from the server: the audio is never decoded whole in the browser
        const res = peaks ? await fetch(peaks, { credentials: 'same-origin' }) : null;
        if (res && !res.ok) {
          const body = await res.json().catch(() => ({ error: res.statusText }));
          throw new Error(body.error || res.statusText);
        }
        const p = res ? await res.json() as { channels: number[][]; durationMs: number } : null;
        if (cancelled) return;
        if (p) await instance.load(url, p.channels.map((c) => c.map((v) => v / 255)), p.durationMs / 1000);
        else await instance.load(url);
      } catch (err) {
        if (!cancelled) { setError((err as Error).message); setState('error'); }
      }
    })();
    return () => {
      cancelled = true;
      instance.destroy();
      graph.current?.ctx.close();
      graph.current = null;
    };
  }, [recordingId]); // eslint-disable-line react-hooks/exhaustive-deps

  /** Builds the channel-routing graph on first use (needs a user gesture). */
  const applyMode = (m: Mode) => {
    setMode(m);
    if (!ws.current) return;
    if (!graph.current) {
      const ctx = new AudioContext();
      const src = ctx.createMediaElementSource(ws.current.getMediaElement());
      const split = ctx.createChannelSplitter(2);
      const merge = ctx.createChannelMerger(2);
      src.connect(split);
      // gains: [L→L, L→R, R→L, R→R]
      const gains = [0, 1, 2, 3].map(() => ctx.createGain());
      split.connect(gains[0], 0); gains[0].connect(merge, 0, 0);
      split.connect(gains[1], 0); gains[1].connect(merge, 0, 1);
      split.connect(gains[2], 1); gains[2].connect(merge, 0, 0);
      split.connect(gains[3], 1); gains[3].connect(merge, 0, 1);
      merge.connect(ctx.destination);
      graph.current = { ctx, gains };
    }
    const g = graph.current.gains;
    const set = (a: number, b: number, c: number, d: number) => [a, b, c, d].forEach((v, i) => { g[i].gain.value = v; });
    if (m === 'stereo') set(1, 0, 0, 1);
    if (m === 'local') set(1, 1, 0, 0);
    if (m === 'remote') set(0, 0, 1, 1);
  };

  return (
    <Stack gap="xs">
      {state === 'error' && <Alert color="red" title="Cannot play this recording">{error}</Alert>}
      <div style={{ position: 'relative' }}>
        <div ref={container} />
        {/* where the call moved from one logger to the next */}
        {parts && total > 0 && parts.slice(1).map((p) => (
          <Tooltip key={p.id} label={`Part ${p.index} from ${duration(p.offsetMs)}${p.recorder ? ` · ${p.recorder}` : ''}`}>
            <div aria-hidden style={{ position: 'absolute', top: 0, bottom: 0, width: 2, left: `${Math.min(100, (p.offsetMs / 1000 / total) * 100)}%`, background: 'var(--mantine-color-orange-6)', opacity: 0.8 }} />
          </Tooltip>
        ))}
        {state === 'loading' && <Group justify="center" style={{ position: 'absolute', inset: 0 }}><Loader size="sm" /></Group>}
      </div>
      <Group justify="space-between" wrap="wrap" gap="xs">
        <Group gap={4}>
          <Tooltip label="Back 5 s"><ActionIcon variant="default" disabled={state !== 'ready'} onClick={() => ws.current?.skip(-5)}><IconRewindBackward5 size={18} /></ActionIcon></Tooltip>
          <ActionIcon size="lg" radius="xl" disabled={state !== 'ready'} onClick={() => ws.current?.playPause()} aria-label={playing ? 'Pause' : 'Play'}>
            {playing ? <IconPlayerPause size={20} /> : <IconPlayerPlay size={20} />}
          </ActionIcon>
          <Tooltip label="Forward 5 s"><ActionIcon variant="default" disabled={state !== 'ready'} onClick={() => ws.current?.skip(5)}><IconRewindForward5 size={18} /></ActionIcon></Tooltip>
          <Text size="sm" ml="xs" className="mono">{duration(time * 1000)} / {duration(total * 1000)}</Text>
        </Group>
        <Group gap="xs">
          {mixed
            ? <Tooltip label="This call was archived as one mono file with both sides mixed, so they can't be played separately"><Text size="xs" c="dimmed">Both sides mixed (mono)</Text></Tooltip>
            : <SegmentedControl size="xs" value={mode} onChange={(v) => applyMode(v as Mode)} disabled={state !== 'ready'}
              data={[{ value: 'stereo', label: 'Both (stereo)' }, { value: 'local', label: 'Trader only' }, { value: 'remote', label: 'Counterparty only' }]} />}
          <Select size="xs" w={80} value={rate} allowDeselect={false} disabled={state !== 'ready'}
            onChange={(v) => { setRate(v!); ws.current?.setPlaybackRate(Number(v), true); }}
            data={['0.75', '1', '1.25', '1.5', '2'].map((r) => ({ value: r, label: `${r}×` }))} />
        </Group>
      </Group>
      {parts && (
        <Text size="xs" c="dimmed">
          Whole call, joined from {parts.length} parts (moved between loggers):{' '}
          {parts.map((p, i) => (
            <span key={p.id}>{i ? ' · ' : ''}<Text span size="xs" c="blue" style={{ cursor: 'pointer' }} onClick={() => { ws.current?.setTime(p.offsetMs / 1000); }}>
              part {p.index} at {duration(p.offsetMs)}{p.recorder ? ` (${p.recorder})` : ''}</Text></span>
          ))}
          {openedAtMs > 0 && <> · you opened the part at {duration(openedAtMs)}</>}
        </Text>
      )}
      <Group gap="md" justify="space-between">
        <Group gap="md">
          <Text size="xs" c="dimmed"><span aria-hidden style={{ color: '#748ffc' }}>■</span> Upper waveform: trader (local)</Text>
          <Text size="xs" c="dimmed"><span aria-hidden style={{ color: '#63e6be' }}>■</span> Lower waveform: counterparty (remote)</Text>
        </Group>
        <Text size="xs" c="dimmed">Keys: <b>Space</b> play/pause · <b>← →</b> 5 s · <b>[ ]</b> transcript line · <b>P N</b> previous/next call</Text>
      </Group>
    </Stack>
  );
});
Player.displayName = 'Player';
