import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import timezone from 'dayjs/plugin/timezone';
import advancedFormat from 'dayjs/plugin/advancedFormat';

dayjs.extend(utc);
dayjs.extend(timezone);
dayjs.extend(advancedFormat);

// Every timestamp is shown in one explicit zone (site time zone, or UTC) with its label — evidence must be unambiguous.
let zone = 'UTC';
export function setDisplayZone(z: string) { zone = z; }
export const displayZone = () => zone;

const inZone = (v: string | Date) => dayjs(v).tz(zone);
export const dateTime = (v: string | Date | null | undefined) => (v ? inZone(v).format('DD MMM YYYY HH:mm:ss z') : '—');
export const date = (v: string | Date | null | undefined) => (v ? inZone(v).format('DD MMM YYYY') : '—');
export const time = (v: string | Date | null | undefined) => (v ? inZone(v).format('HH:mm:ss z') : '—');
export const zoneLabel = () => dayjs().tz(zone).format('z');
/** A time in a given zone, with the zone's abbreviation and UTC offset. */
export const dateTimeIn = (v: string | Date | null | undefined, tz: string | null | undefined) =>
  (v && tz ? `${dayjs(v).tz(tz).format('DD MMM YYYY HH:mm:ss')} ${tz} (UTC${dayjs(v).tz(tz).format('Z')})` : '—');
/** Prefer the local clock value captured at archive time; older rows only have the zone snapshot. */
export const recordedTime = (v: string | Date | null | undefined, tz: string | null | undefined, saved: string | null | undefined) =>
  saved ? `${saved.replace('T', ' ')} (${tz || 'time zone unknown'})` : tz && v ? `${dateTimeIn(v, tz)} (calculated)` : '—';
export const utcTime = (v: string | Date | null | undefined) => (v ? `${dayjs(v).utc().format('DD MMM YYYY HH:mm:ss')} UTC` : '—');
/** Every IANA time zone the browser knows (Europe/London, America/New_York …). */
export const TIME_ZONES: string[] = (() => {
  try { return (Intl as unknown as { supportedValuesOf: (k: string) => string[] }).supportedValuesOf('timeZone'); } catch { return ['UTC', 'Europe/London', 'America/New_York', 'Asia/Hong_Kong', 'Asia/Singapore', 'Asia/Tokyo']; }
})();

export function duration(ms: number | null | undefined) {
  if (ms == null) return '—';
  const s = Math.round(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

export function bytes(n: number | null | undefined) {
  if (n == null) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = Number(n);
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(i ? 1 : 0)} ${units[i]}`;
}

export const years = (days: number) => (days % 365 === 0 ? `${days / 365} yr` : days >= 365 ? `${(days / 365).toFixed(1)} yr` : `${days} d`);

export const LINE_TYPE_LABEL: Record<string, string> = { hoot: 'Hoot', ard: 'ARD', mrd: 'MRD', dial: 'Dial' };
export const LINE_TYPE_COLOR: Record<string, string> = { hoot: 'grape', ard: 'blue', mrd: 'teal', dial: 'gray' };
export const ORG_TYPE_LABEL: Record<string, string> = { firm: 'Firm', region: 'Region', site: 'Site', desk: 'Desk', team: 'Team' };

/** Where a record came from (SIPREC calls and imported platforms). */
export const CHANNEL_LABEL: Record<string, string> = {
  siprec: 'SIPREC', cisco_bib: 'Cisco BiB', bt_vrcommand: 'IPTrade recorder API', zoom_meeting: 'Zoom meeting', zoom_phone: 'Zoom Phone', zoom_chat: 'Zoom chat',
  genesys_voice: 'Genesys voice', genesys_chat: 'Genesys digital', teams_chat: 'Teams chat',
  bloomberg_ib: 'Bloomberg IB', bloomberg_msg: 'Bloomberg MSG',
};
export const MEDIA_LABEL: Record<string, string> = { voice: 'Call', video: 'Video meeting', chat: 'Chat' };
export const QUALITY_LABEL: Record<string, string> = { ok: 'Audio OK', incomplete: 'Audio incomplete', late_start: 'Audio started late', no_audio: 'No audio' };
export const SPEECH_LABEL: Record<string, string> = { speech: 'Speech on both sides', one_way: 'Speech on one side only', no_speech: 'No speech detected' };
export const CODEC_LABEL: Record<string, string> = { pcm_s16le: 'WAV 16-bit PCM', pcm_alaw: 'WAV G.711 A-law', pcm_mulaw: 'WAV G.711 µ-law', flac: 'FLAC', opus: 'Opus' };
/** Codecs calls arrive in (on the network, before the logger decodes them). */
export const WIRE_CODEC_LABEL: Record<string, string> = { pcmu: 'G.711 µ-law (PCMU)', pcma: 'G.711 A-law (PCMA)', g722: 'G.722 (wideband)', g729: 'G.729', opus: 'Opus' };
/** Settings → Archiving & speech choices (also on the Archive page). */
export const ARCHIVE_FORMAT_OPTIONS = [
  { value: 'separate', label: 'One WAV per side (TX and RX separately)' },
  { value: 'stereo', label: 'One stereo WAV: TX on the left, RX on the right' },
  { value: 'mono', label: 'One mono WAV: both sides mixed (sides cannot be separated later)' },
];
export const ARCHIVE_ENCODING_OPTIONS = [
  { value: 'pcm16', label: 'WAV 16-bit PCM: lossless, as recorded (about 58 MB per side per hour at 8 kHz)' },
  { value: 'g711', label: 'WAV G.711: 8 kHz, half the size (about 29 MB); bit-exact for calls that arrived as G.711' },
  { value: 'flac', label: 'FLAC: lossless, compressed (typically 20–35 MB)' },
  { value: 'opus', label: 'Opus: compressed, smallest; very good speech but not bit-exact (about 7 MB at 16 kbit/s)' },
];
export const OPUS_KBPS_OPTIONS = [12, 16, 24, 32, 48].map((v) => ({ value: String(v), label: `${v} kbit/s` }));
export const ARCHIVE_FORMAT_LABEL: Record<string, string> = { separate: 'One WAV per side', stereo: 'One stereo WAV (TX left, RX right)', mono: 'One mono WAV (sides mixed)' };
export const QUALITY_FILTER: Record<string, string> = { problems: 'Any problem', incomplete: 'Audio incomplete', late_start: 'Audio started late', no_audio: 'No audio', ok: 'No problems' };
