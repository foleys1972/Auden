'use strict';
/**
 * A call moved between loggers (planned maintenance, or a failover) is archived in parts: one recording per logger,
 * each written once, hashed and sealed as captured. They are never merged in the archive. Instead they share a
 * call_group, and search, replay, download and export treat the group as one call:
 *
 *   linking   parts are linked only by the move markers the loggers record (call_meta.moved_from_logger /
 *             moved_to_logger, with the same Call-ID and integration) — never by the Call-ID alone, which 2N copies
 *             of one call also share
 *   timeline  each part's audio starts at its recording's start time. Part n plays from where the part before it
 *             stopped (a planned move overlaps by a second or two: the old logger records until the source has
 *             switched); a gap (a failover) is silence
 *   replay    one stereo WAV (left = local, right = remote) built from the parts' own playback copies, after their
 *             hashes are checked
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { db } = require('../db');
const wav = require('./wav');
const paths = require('../paths');

const NEAR = "interval '12 hours'";

/** Logger ids a recording's call metadata says it was moved from / to. */
const movedFrom = (cm) => Number(cm && cm.moved_from_logger) || null;
const movedTo = (cm) => Number(cm && cm.moved_to_logger) || null;

/**
 * After a recording is archived: links it with the other parts of its call, whichever arrives first (a failed
 * logger's part is only uploaded when that logger comes back, after the part that continued it).
 * @param {import('pg').PoolClient} c  @param {number} recId
 * @returns {Promise<string|null>} the call group, if it is part of one
 */
async function link(c, recId) {
  const { rows: [r] } = await c.query('SELECT id, uuid, sip_call_id, integration_id, recorder_id, start_time, call_meta, call_group FROM recordings WHERE id = $1', [recId]);
  if (!r || !r.sip_call_id) return null;
  const { rows: near } = await c.query(
    `SELECT id, uuid, recorder_id, start_time, call_meta, call_group FROM recordings
     WHERE sip_call_id = $1 AND integration_id IS NOT DISTINCT FROM $2 AND id <> $3
       AND start_time BETWEEN $4::timestamptz - ${NEAR} AND $4::timestamptz + ${NEAR}`,
    [r.sip_call_id, r.integration_id, r.id, r.start_time],
  );
  const before = (x, y) => new Date(x.start_time) <= new Date(y.start_time);
  // x then y: y continued x (y was moved from x's logger), or x was moved on to y's logger
  // (a long call cut into recordings: only the same part on the other logger, not an earlier part of the call)
  const samePart = (x, y) => (Number(x.call_meta && x.call_meta.split_index) || 1) === (Number(y.call_meta && y.call_meta.split_index) || 1);
  const follows = (x, y) => before(x, y) && samePart(x, y) && ((movedFrom(y.call_meta) && movedFrom(y.call_meta) === Number(x.recorder_id))
    || (movedTo(x.call_meta) && movedTo(x.call_meta) === Number(y.recorder_id)));
  const linked = near.filter((x) => follows(x, r) || follows(r, x));
  if (!linked.length && !movedFrom(r.call_meta) && !movedTo(r.call_meta)) return null;
  const groups = [...new Set([r.call_group, ...linked.map((x) => x.call_group)].filter(Boolean))].sort();
  const key = groups[0] || `call:${r.uuid}`;
  await c.query(
    'UPDATE recordings SET call_group = $1 WHERE id = ANY($2::bigint[]) OR call_group = ANY($3::text[])',
    [key, [r.id, ...linked.map((x) => x.id)], groups],
  );
  return key;
}

/**
 * The parts of a recording's call that this user can see, in order, with their place on the call's timeline.
 * One entry (the recording itself) when it is not part of a moved call.
 */
async function partsOf(rec, scope) {
  if (!rec.call_group) return null;
  const { rows } = await db().query(
    `SELECT r.id, r.uuid, r.start_time, r.end_time, r.duration_ms, r.end_reason, r.status, r.org_unit_id, r.archive_format,
            r.call_meta->>'segment' AS segment, r.recorder_id, rc.name AS recorder_name
     FROM recordings r LEFT JOIN recorders rc ON rc.id = r.recorder_id
     WHERE r.call_group = $1 AND r.org_unit_id = ANY($2::bigint[]) ORDER BY r.start_time, r.id`, [rec.call_group, scope],
  );
  const { rows: [{ n }] } = await db().query('SELECT COUNT(*)::int AS n FROM recordings WHERE call_group = $1', [rec.call_group]);
  if (rows.length < 2) return null;
  const t0 = new Date(rows[0].start_time).getTime();
  const end = Math.max(...rows.map((p) => new Date(p.end_time).getTime()));
  return {
    group: rec.call_group, hidden: n - rows.length, // parts filed where this user cannot see them
    startTime: rows[0].start_time, endTime: new Date(end).toISOString(), durationMs: end - t0,
    parts: rows.map((p, i) => ({ ...p, index: i + 1, offsetMs: new Date(p.start_time).getTime() - t0 })),
  };
}

/** Transcript lines of every part, on the call's timeline. */
async function transcript(call) {
  const ids = call.parts.map((p) => p.id);
  const { rows } = await db().query(
    'SELECT recording_id, stream_label, speaker, start_ms, end_ms, text, confidence FROM transcript_segments WHERE recording_id = ANY($1::bigint[]) ORDER BY recording_id, start_ms', [ids],
  );
  const off = new Map(call.parts.map((p) => [String(p.id), p.offsetMs]));
  return rows.map((t) => ({ ...t, start_ms: t.start_ms + off.get(String(t.recording_id)), end_ms: t.end_ms + off.get(String(t.recording_id)), part: call.parts.find((p) => String(p.id) === String(t.recording_id)).index }))
    .sort((a, b) => a.start_ms - b.start_ms);
}

const CHUNK_FRAMES = 8000 * 10;

/**
 * Joins the parts' stereo playback files into one stereo WAV on the call's timeline, a chunk at a time (an all-day
 * line needs no more memory than a short call). Overlaps are trimmed: a part starts where the one before it ended.
 * @param {Array<{file:string, startMs:number}>} pieces  stereo 16-bit WAVs, in call order
 * @returns {Promise<{rate:number, joins:Array<{atMs:number, gapMs:number, overlapMs:number}>}>}
 */
async function join(pieces, out) {
  const infos = pieces.map((p) => wav.info(p.file));
  const rate = infos[0].sampleRate;
  if (infos.some((i) => i.sampleRate !== rate || i.channels !== 2 || i.bits !== 16)) throw new Error('the parts of this call have different audio formats');
  const t0 = pieces[0].startMs;
  const segs = [];
  const joins = [];
  let prevEnd = 0; // in output frames
  pieces.forEach((p, i) => {
    const frames = infos[i].dataBytes >> 2;
    const at = Math.round(((p.startMs - t0) / 1000) * rate);
    const skip = Math.max(0, prevEnd - at);
    if (i > 0) joins.push({ atMs: Math.round((Math.max(at, prevEnd) / rate) * 1000), gapMs: Math.round((Math.max(0, at - prevEnd) / rate) * 1000), overlapMs: Math.round((skip / rate) * 1000) });
    if (frames > skip) segs.push({ i, outFrom: at + skip, srcFrom: skip, frames: frames - skip });
    prevEnd = Math.max(prevEnd, at + frames);
  });
  const total = Math.max(0, ...segs.map((s) => s.outFrom + s.frames));
  const fhs = await Promise.all(pieces.map((p) => fs.promises.open(p.file, 'r')));
  const outFh = await fs.promises.open(out, 'w');
  try {
    await outFh.write(wav.header(total * 4, rate, 2), 0, 44, 0);
    const buf = Buffer.alloc(CHUNK_FRAMES * 4);
    for (let f0 = 0; f0 < total; f0 += CHUNK_FRAMES) {
      const n = Math.min(CHUNK_FRAMES, total - f0);
      buf.fill(0, 0, n * 4); // a gap between parts is silence
      for (const s of segs) {
        const a = Math.max(f0, s.outFrom);
        const b = Math.min(f0 + n, s.outFrom + s.frames);
        if (a >= b) continue;
        await fhs[s.i].read(buf, (a - f0) * 4, (b - a) * 4, infos[s.i].dataOffset + (s.srcFrom + a - s.outFrom) * 4);
      }
      await outFh.write(buf, 0, n * 4, 44 + f0 * 4);
    }
  } finally {
    await Promise.all([...fhs, outFh].map((h) => h.close()));
  }
  return { rate, joins };
}

/** Joined playback copies being built, and built ones (by the parts' uuids). */
const building = new Map();

/**
 * The whole call as one stereo WAV: each part's playback file (hash-checked by replayFile when asked), joined.
 * @param {object} call  partsOf()
 * @param {(part) => Promise<{file?:string, error?:string, status?:number}>} partFile  one part's stereo playback file
 */
async function replayCall(call, partFile) {
  const name = `call-${call.parts.map((p) => p.uuid).join('_')}.wav`;
  const file = path.join(paths.cacheDir(), name);
  if (fs.existsSync(file) && fs.existsSync(`${file}.json`)) return { file, ...JSON.parse(fs.readFileSync(`${file}.json`, 'utf8')) };
  if (!building.has(name)) {
    building.set(name, (async () => {
      const pieces = [];
      for (const p of call.parts) {
        if (p.status !== 'archived') return { status: 410, error: `part ${p.index} of this call is ${p.status}` };
        const out = await partFile(p);
        if (out.error) return { ...out, error: `part ${p.index}: ${out.error}` };
        pieces.push({ file: out.file, startMs: new Date(p.start_time).getTime() });
      }
      const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      try {
        const info = await join(pieces, tmp);
        await fs.promises.rename(tmp, file);
        fs.writeFileSync(`${file}.json`, JSON.stringify({ joins: info.joins }));
        return { file, joins: info.joins };
      } catch (err) {
        return { status: 409, error: err.message };
      } finally {
        fs.rmSync(tmp, { force: true });
      }
    })().finally(() => building.delete(name)));
  }
  return building.get(name);
}

/** Drops joined copies that contain a recording (it was purged, or its files changed). */
function dropCache(uuid) {
  const dir = paths.cacheDir();
  try {
    for (const f of fs.readdirSync(dir)) if ((f.startsWith('call-') || f.startsWith('peaks-call-')) && f.includes(uuid)) fs.rmSync(path.join(dir, f), { force: true });
  } catch { /* no cache folder yet */ }
}

module.exports = { link, partsOf, transcript, join, replayCall, dropCache, movedFrom, movedTo };
