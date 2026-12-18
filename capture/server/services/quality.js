'use strict';
/**
 * Call quality, worked out when a logger's recording is archived, from the logger's per-stream packet
 * statistics (recorder/lib/stream-writer.js) and the session's hold time and end reason.
 *
 *   coverage    audio packets received ÷ packets expected while the stream was part of the call and not on hold
 *               (G.711 at 20 ms per packet, the only packet time the loggers negotiate)
 *   lateStart   how long after a stream joined the call its first audio arrived
 *
 * Flags, worst first: no_audio (no stream received anything), incomplete (a stream below the minimum
 * coverage), late_start (a stream's audio began late), ok.
 */
const PTIME_MS = 20;

/**
 * @param {object} s  the logger's session: { endReason, heldMs, streams: [{ label, durationMs, stats }] }
 * @param {{minCoveragePct:number, lateStartSec:number}} t  thresholds (Settings → Monitoring)
 * @param {number} callMs  the recording's length
 * @returns {{flag:string, coveragePct:number|null, lateStartMs:number|null, heldMs:number, endReason:string|null, streams:object[]}|null}
 */
function assess(s, t, callMs) {
  const streams = (s && Array.isArray(s.streams) ? s.streams : []).filter((x) => x && x.stats && typeof x.stats.received === 'number');
  if (!streams.length) return null; // not from a logger that reports statistics
  const heldMs = Math.max(0, Number(s.heldMs) || 0);
  const out = streams.map((x) => {
    const st = x.stats;
    const joinMs = Math.max(0, Number(st.joinMs) || 0);
    const activeMs = Math.max(0, callMs - joinMs - heldMs);
    const expected = Math.floor(activeMs / PTIME_MS);
    // audio that arrived but could not be decoded (G.722 / G.729 without ffmpeg) is missing from the recording
    const received = st.decodeError ? 0 : Number(st.received) || 0;
    const coverage = expected > 0 ? Math.min(1, received / expected) : (received > 0 ? 1 : 0);
    const first = st.firstPacketMs == null ? null : Number(st.firstPacketMs);
    return {
      label: String(x.label),
      codec: typeof st.codec === 'string' ? st.codec : null, // the codec the audio arrived in
      received, expected,
      coveragePct: Math.round(coverage * 1000) / 10,
      lost: Number(st.lost) || 0,
      rejected: Number(st.foreign) || 0,
      joinMs,
      lateStartMs: first == null ? null : Math.max(0, first - joinMs),
    };
  });
  const total = out.reduce((a, x) => a + x.received, 0);
  const worst = Math.min(...out.map((x) => x.coveragePct));
  const late = Math.max(...out.map((x) => (x.lateStartMs == null ? 0 : x.lateStartMs)));
  let flag = 'ok';
  if (total === 0) flag = 'no_audio';
  else if (worst < t.minCoveragePct) flag = 'incomplete';
  else if (late > t.lateStartSec * 1000) flag = 'late_start';
  return {
    flag,
    coveragePct: worst,
    lateStartMs: late || 0,
    heldMs,
    endReason: s.endReason ? String(s.endReason).slice(0, 200) : null,
    streams: out,
  };
}

const LABEL = { ok: 'OK', incomplete: 'Audio incomplete', late_start: 'Audio started late', no_audio: 'No audio' };

function secs(ms) {
  const s = Math.max(0, Number(ms) || 0) / 1000;
  return s < 10 ? `${(Math.round(s * 10) / 10).toFixed(1)} seconds` : `${Math.round(s)} seconds`;
}

/** Plain text for how the logger closed the recording. Unknown reasons are returned as stored. */
function ended(reason) {
  const r = reason == null ? '' : String(reason);
  if (!r) return null;
  if (r === 'bye') return 'The source sent BYE. The call ended normally.';
  if (r === 'cancelled') return 'The call was cancelled before it was answered.';
  if (r === 'split') return 'The call carried on: long calls are cut into recordings of a set length (Settings → Recording), and the next recording continues it.';
  if (r === 'moved') return 'The call was moved to another logger (planned maintenance) and carried on there: the rest of it is the next segment.';
  if (r === 'recorder shutting down') return 'The logger was stopped while this call was still up, so the recording closed then.';
  if (r === 'control session lost') return 'The turret\'s control session closed before it sent StopRecording. Audio up to then was kept.';
  if (r === 'logger drained') return 'The logger was drained, so its control session was closed. Audio up to then was kept. The turret continues the call through its next recorder.';
  if (r === 'recovered after recorder restart') return 'The logger restarted while this call was up. Audio up to the restart was kept.';
  if (/^no audio for /i.test(r)) return `Audio stopped and no BYE reached the logger, so the logger closed the recording (${r}).`;
  if (/session timer/i.test(r)) return `The SIP session timer expired and the logger closed the recording (${r}).`;
  if (/maximum/i.test(r)) return `The call reached the logger's maximum length and was closed (${r}).`;
  return r;
}

/**
 * Why a stored quality object was flagged, in one paragraph. Null when there is nothing to explain.
 * Uses the fields kept on recordings.quality (coverage, per-stream packets, end reason).
 */
function explain(q) {
  if (!q || !q.flag || q.flag === 'ok') return null;
  const streams = Array.isArray(q.streams) ? q.streams : [];
  const lost = streams.reduce((a, s) => a + (Number(s.lost) || 0), 0);
  const rejected = streams.reduce((a, s) => a + (Number(s.rejected) || 0), 0);
  const gaps = streams.map((s) => Math.max(0, (Number(s.expected) || 0) - (Number(s.received) || 0)) * PTIME_MS);
  const worst = gaps.length ? Math.max(...gaps) : 0;
  const similar = gaps.length >= 2 && gaps.every((g) => Math.abs(g - worst) < 500);
  const end = ended(q.endReason);
  const held = Number(q.heldMs) || 0;
  const late = Number(q.lateStartMs) || 0;
  const sentences = [];
  if (q.flag === 'no_audio') {
    sentences.push('No audio packets arrived on any side, so there is nothing to play.');
  } else if (q.flag === 'late_start') {
    sentences.push(`Audio started ${secs(late)} after the call was set up. A recording is marked late when that delay is over the limit in Settings → Monitoring.`);
  } else {
    const pct = q.coveragePct == null ? null : q.coveragePct;
    sentences.push(pct == null
      ? 'Less of the call was received than the coverage set in Settings → Monitoring.'
      : `${pct}% of the audio expected for the length of the call was received. A recording is marked incomplete below the coverage set in Settings → Monitoring.`);
    if (lost === 0 && rejected === 0 && worst >= 1000) {
      const who = similar || streams.length < 2
        ? `Sending stopped about ${secs(worst)} before the call ended`
        : streams.map((s, i) => `stream ${s.label} stopped about ${secs(gaps[i])} early`).join('; ');
      sentences.push(`No packets were lost in the middle. ${who}, and that quiet tail is the shortfall.`);
    } else if (lost > 0) {
      sentences.push(`${lost} packet${lost === 1 ? ' was' : 's were'} missing from the RTP sequence${rejected ? `, and ${rejected} from another source ${rejected === 1 ? 'was' : 'were'} rejected` : ''}.`);
    } else if (rejected > 0) {
      sentences.push(`${rejected} packet${rejected === 1 ? '' : 's'} arrived from another source and ${rejected === 1 ? 'was' : 'were'} rejected.`);
    }
  }
  if (held) sentences.push(`Time on hold (${secs(held)}) is not counted.`);
  if (end) sentences.push(end);
  return sentences.join(' ');
}

module.exports = { assess, explain, ended, LABEL, PTIME_MS };
