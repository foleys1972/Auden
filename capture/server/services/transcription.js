'use strict';
/**
 * Transcription of a logger's call, on each side separately, before the sides are combined.
 *
 * Settings → Archiving & speech → Transcription:
 *   none    nothing is transcribed; the call is archived straight away
 *   server  the console waits, and a transcription server pulls the audio, then posts the lines back
 *
 * A transcription server is an Auden Oversight node (role "oversight", or a retired "transcriber"). Draining it stops it taking new
 * calls. Calls are archived first, so they can be searched, and a server adds the lines when it catches up.
 *
 * Segments are { streamLabel, speaker, startMs, endMs, text, confidence }.
 */
const fs = require('fs');
const path = require('path');
const { db } = require('../db');
const store = require('./archive-store');
const settings = require('./settings');
const wav = require('./wav');
const { HttpError } = require('../http');

const PROVIDERS = {
  none: async () => [],
};

const LEASE = '2 hours';

async function transcribe(provider, streams, ctx) {
  const fn = PROVIDERS[provider || 'none'];
  if (!fn) throw new Error(`unknown transcription provider "${provider}"`);
  return fn(streams, ctx);
}

/** The joined side files a transcription server should read. */
const safeName = (name) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(String(name || '')) && !String(name).includes('..');

function sideFiles(payload) {
  const listed = Array.isArray(payload.transcriptStreams) ? payload.transcriptStreams : [];
  return listed.filter((s) => s && safeName(s.file) && /^[A-Za-z0-9_-]{1,40}$/.test(String(s.label || '')));
}

function jobView(row) {
  const payload = row.payload || {};
  const sides = sideFiles(payload).map((s) => {
    const file = path.join(row.dir, s.file);
    let durationMs = null;
    try { durationMs = wav.info(file).durationMs; } catch { /* the server reports a missing file when it downloads */ }
    return { label: s.label, role: s.role || 'mixed', file: s.file, durationMs };
  });
  return {
    id: Number(row.id),
    sessionKey: row.session_key,
    startTime: payload.args && payload.args.startTime ? payload.args.startTime : null,
    streams: sides,
  };
}

/**
 * Gives this transcription server up to `limit` calls that have finished the speech check.
 * A claim lasts two hours; a server that dies releases the call for another one.
 */
/**
 * Calls being recorded on this transcription server's own machine. A server on its own hardware
 * is not slowed by calls recorded somewhere else; it only gives way when it shares the box.
 */
async function capturePace(recorder) {
  const status = (recorder && recorder.status) || {};
  const host = typeof status.hostname === 'string' ? status.hostname : '';
  const address = typeof status.address === 'string' ? status.address : '';
  const { rows: [r] } = await db().query(
    `SELECT COALESCE(SUM(COALESCE((status->>'activeCalls')::int, 0)), 0)::int AS recordings
     FROM recorders
     WHERE role = 'logger' AND enabled AND last_seen_at > now() - interval '90 seconds'
       AND (($1 <> '' AND status->>'hostname' = $1) OR ($2 <> '' AND status->>'address' = $2))`,
    [host, address],
  );
  return { recordings: Number(r.recordings) || 0 };
}

async function claim(recorder, limit, c = null, onlyId = null, reclaim = false) {
  const n = Math.max(1, Math.min(32, Number(limit) || 1));
  if (recorder.mode !== 'active') return [];
  const m = await settings.get('processing');
  if (m.transcription !== 'server') return [];
  // A job this server already holds is not returned again, or the next free slot repeats the call already
  // running. reclaim is only for the first ask after a restart, so those calls are picked up rather than
  // waiting out the lease.
  const { rows } = await (c || db()).query(
    `UPDATE ingest_queue q SET transcriber_id = $1, transcript_claimed_at = now()
     WHERE q.id IN (
       SELECT id FROM ingest_queue
       WHERE state = 'awaiting_transcript'
         AND ($3::bigint IS NULL OR id = $3)
         AND (transcriber_id IS NULL
           OR transcript_claimed_at < now() - interval '${LEASE}'
           OR ($4::boolean AND transcriber_id = $1))
       ORDER BY (transcriber_id IS NOT NULL), id
       LIMIT $2
       FOR UPDATE SKIP LOCKED
     )
     RETURNING q.id, q.session_key, q.payload, q.dir`,
    [recorder.id, n, onlyId, !!reclaim],
  );
  return rows.map(jobView);
}

/** Absolute path of one side of a job this server currently holds, or null. */
async function audioPath(recorder, jobId, fileName, c = null) {
  if (!safeName(fileName)) return null;
  const { rows: [row] } = await (c || db()).query(
    `SELECT dir, payload FROM ingest_queue WHERE id = $1 AND state = 'awaiting_transcript' AND transcriber_id = $2`,
    [Number(jobId), recorder.id],
  );
  if (!row) return null;
  if (!sideFiles(row.payload).some((s) => s.file === fileName)) return null;
  const dir = path.resolve(row.dir);
  const full = path.resolve(dir, fileName);
  if (!full.startsWith(dir + path.sep)) return null;
  if (!fs.existsSync(full)) return null;
  return full;
}

/**
 * The model Auden Oversight says produced the lines: { id, name, provider, model, location, node }. Kept short and
 * plain; location is local or cloud. Null when the server did not say (older Oversight, or the retired transcriber).
 */
function engineOf(e, recorder) {
  if (!e || typeof e !== 'object') return null;
  const s = (v, n = 80) => (v === null || v === undefined || v === '' ? null : String(v).replace(/[\u0000-\u001f]/g, ' ').slice(0, n));
  const out = { id: s(e.id), name: s(e.name, 120), provider: s(e.provider), model: s(e.model), location: e.location === 'cloud' ? 'cloud' : 'local' };
  if (!out.name && !out.provider) return null;
  if (recorder) out.node = s(recorder.name);
  return out;
}

const segmentsOf = (list) => (Array.isArray(list) ? list : []).slice(0, 20000)
  .filter((t) => t && typeof t.text === 'string' && t.text.trim() && Number.isFinite(Number(t.startMs)) && Number.isFinite(Number(t.endMs)))
  .map((t) => ({
    streamLabel: String(t.streamLabel || '').slice(0, 40),
    speaker: t.speaker ? String(t.speaker).slice(0, 200) : null,
    startMs: Math.max(0, Math.round(Number(t.startMs))),
    endMs: Math.max(0, Math.round(Number(t.endMs))),
    text: t.text.trim().slice(0, 20000),
    confidence: Number.isFinite(Number(t.confidence)) ? Number(t.confidence) : null,
  }))
  .filter((t) => t.streamLabel && t.endMs >= t.startMs);

/**
 * The transcription server finished a call, or could not.
 * A finished call goes back on the archive queue with its lines.
 * Repeated failures archive the call without a transcript, so the archive is not blocked.
 */
async function writeTranscriptFile(rec, segments, c) {
  if (!rec || !rec.archive_key) return;
  const key = `${rec.archive_key}/transcript.json`;
  if (await store.exists(key)) return;
  const put = await store.putBuffer(key, Buffer.from(JSON.stringify(segments, null, 2)), { store: rec.archive_store });
  await c.query('UPDATE recordings SET archive_bytes = COALESCE(archive_bytes, 0) + $2 WHERE id = $1', [rec.id, put.size]);
}

/** Lines for a call that is already in the archive. Search picks them up from the segments. */
async function attach(recordingId, segments, c, engine = null) {
  await c.query('DELETE FROM transcript_segments WHERE recording_id = $1', [recordingId]);
  await c.query('UPDATE recordings SET transcript_engine = $2 WHERE id = $1', [recordingId, engine]);
  for (const t of segments) {
    await c.query(
      `INSERT INTO transcript_segments (recording_id, stream_label, speaker, start_ms, end_ms, text, confidence)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [recordingId, t.streamLabel, t.speaker, t.startMs, t.endMs, t.text, t.confidence],
    );
  }
  await c.query('SELECT refresh_recording_search($1)', [recordingId]);
  const { rows: [rec] } = await c.query('SELECT id, archive_key, archive_store FROM recordings WHERE id = $1', [recordingId]);
  if (rec) await writeTranscriptFile(rec, segments, c);
}

async function complete(recorder, jobId, body, c = null) {
  const q = c || db();
  const { rows: [row] } = await q.query(
    `SELECT id, payload, recording_id, dir FROM ingest_queue WHERE id = $1 AND state = 'awaiting_transcript' AND transcriber_id = $2`,
    [Number(jobId), recorder.id],
  );
  if (!row) throw new HttpError(404, 'transcription job not found');
  const b = body || {};
  if (b.error) {
    const tries = (Number(row.payload.transcriptTries) || 0) + 1;
    const m = await settings.get('processing');
    const giveUp = tries >= m.failAfterAttempts;
    const payload = { ...row.payload, transcriptTries: tries, ...(giveUp ? { transcriptSkipped: true } : {}) };
    if (row.recording_id && giveUp) {
      await q.query(
        `UPDATE ingest_queue SET payload = $2, state = 'done', stage = 'archived', transcriber_id = NULL,
           transcript_claimed_at = NULL, last_error = $3, done_at = now() WHERE id = $1`,
        [row.id, payload, String(b.error).slice(0, 500)],
      );
      fs.rmSync(row.dir, { recursive: true, force: true });
      return { accepted: true, skipped: true, tries };
    }
    await q.query(
      `UPDATE ingest_queue SET payload = $2, transcriber_id = NULL, transcript_claimed_at = NULL, last_error = $3,
         state = $4, next_attempt_at = now() WHERE id = $1`,
      [row.id, payload, String(b.error).slice(0, 500), giveUp ? 'queued' : 'awaiting_transcript'],
    );
    return { accepted: true, skipped: giveUp, tries };
  }
  const segments = segmentsOf(b.segments);
  const engine = engineOf(b.engine, recorder);
  if (row.recording_id) {
    await attach(row.recording_id, segments, q, engine);
    await q.query(
      `UPDATE ingest_queue SET payload = $2, state = 'done', stage = 'archived', transcriber_id = NULL,
         transcript_claimed_at = NULL, last_error = NULL, done_at = now() WHERE id = $1`,
      [row.id, { ...row.payload, transcript: segments, transcriptSkipped: false }],
    );
    fs.rmSync(row.dir, { recursive: true, force: true });
    return { accepted: true, segments: segments.length };
  }
  const payload = { ...row.payload, transcript: segments, transcriptEngine: engine, transcriptSkipped: false };
  await q.query(
    `UPDATE ingest_queue SET payload = $2, state = 'queued', stage = 'transcribed', transcriber_id = NULL,
       transcript_claimed_at = NULL, last_error = NULL, next_attempt_at = now() WHERE id = $1`,
    [row.id, payload],
  );
  return { accepted: true, segments: segments.length };
}

const dropDirs = (rows) => { for (const r of rows) if (r.dir) fs.rmSync(r.dir, { recursive: true, force: true }); };

/**
 * A claim dies with its server after two hours. Calls not yet archived are sent through so they can be
 * searched; the side files stay for a transcription server to catch up. Turning transcription off finishes
 * calls that are already archived and archives the rest with no transcript.
 */
async function releaseWaiting() {
  const m = await settings.get('processing');
  if (m.transcription !== 'server') {
    await db().query(
      `UPDATE ingest_queue SET state = 'queued', transcriber_id = NULL, transcript_claimed_at = NULL,
         payload = payload || '{"transcriptSkipped":true}'::jsonb,
         last_error = 'transcription was turned off before a server finished this call'
       WHERE state = 'awaiting_transcript' AND recording_id IS NULL`,
    );
    const { rows } = await db().query(
      `UPDATE ingest_queue SET state = 'done', stage = 'archived', done_at = now(), transcriber_id = NULL, transcript_claimed_at = NULL,
         payload = payload || '{"transcriptSkipped":true}'::jsonb,
         last_error = 'transcription was turned off before a server finished this call'
       WHERE state = 'awaiting_transcript' AND recording_id IS NOT NULL
       RETURNING dir`,
    );
    dropDirs(rows);
    return;
  }
  await db().query(
    `UPDATE ingest_queue SET transcriber_id = NULL, transcript_claimed_at = NULL
     WHERE state = 'awaiting_transcript' AND transcript_claimed_at < now() - interval '${LEASE}'`,
  );
  // held back by the old queue: archive them so they can be searched, then a server adds the lines
  await db().query(
    `UPDATE ingest_queue SET state = 'queued', transcriber_id = NULL, transcript_claimed_at = NULL
     WHERE state = 'awaiting_transcript' AND recording_id IS NULL AND transcriber_id IS NULL`,
  );
}

module.exports = { transcribe, PROVIDERS, claim, capturePace, audioPath, complete, releaseWaiting, segmentsOf, engineOf };
