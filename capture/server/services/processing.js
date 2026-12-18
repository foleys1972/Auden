'use strict';
/**
 * Post-processing of logger recordings, before they are archived.
 *
 * A logger's upload is checked (hashes), staged on the console and queued; the logger is told it has been
 * received and frees its spool. The queue is then worked in order, per call:
 *   1. speech check      on each side separately (services/speech.js) — part of the call quality assessment
 *   2. transcription     on each side separately. "None" skips it. "Transcription server" archives the call
 *                        first, so it can be searched, then a server adds the lines when it catches up (services/transcription.js)
 *   3. combining         TX and RX into one WAV, when Settings → Archiving asks for it (services/combine.js)
 *   3b. encoding         16-bit PCM, G.711, FLAC or Opus, as Settings → Archiving asks (services/audio-codec.js)
 *   4. archiving         write-once, with the quality, speech result, transcript and the received stream
 *                        hashes recorded in the manifest (services/ingest.js)
 * A failed step is retried with back-off. After `failAfterAttempts` the call is archived exactly as received
 * (separate streams, no transcript), so a processing fault never keeps a recording out of the archive.
 */
const fs = require('fs');
const path = require('path');
const { db } = require('../db');
const paths = require('../paths');
const settings = require('./settings');
const speech = require('./speech');
const transcription = require('./transcription');
const { combine } = require('./combine');
const wav = require('./wav');
const audioCodec = require('./audio-codec');

const PARALLEL = 4;
const contention = require('../../common/contention');


function processingDir() {
  return paths.ensure(path.join(process.env.CONSOLE_DATA_DIR || 'data', 'processing'));
}

/** Moves an uploaded session's files out of the upload area and queues it. Returns the queue row. */
/** @param {{parked?:boolean}} [o] parked: state 'parked', run only by runOnce({ids}) (tests on a database shared with a live console) */
async function enqueue(recorder, key, uploadDir, job, { parked = false } = {}) {
  const dir = path.join(processingDir(), `${recorder.id}-${key}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.renameSync(uploadDir, dir);
  const { rows: [q] } = await db().query(
    `INSERT INTO ingest_queue (recorder_id, session_key, payload, dir, state) VALUES ($1,$2,$3,$4,${parked ? "'parked'" : "'queued'"})
     ON CONFLICT (recorder_id, session_key) DO NOTHING RETURNING *`,
    [recorder.id, key, job, dir],
  );
  return q || null;
}

/** What a logger is told it delivered: the streams it uploaded, by label/file and hash. */
const receivedFiles = (job) => [...job.streams, ...(job.originals || [])].map((s) => ({
  label: String(s.label), file: s.file, sha256: s.sha256, size_bytes: s.bytes || null,
}));

async function processOne(row, log) {
  const ingestSvc = require('./ingest');
  const m = await settings.get('processing');
  const job = row.payload;
  const received = job.streams.map((s) => ({
    label: String(s.label), role: s.role, aor: s.aor || null, name: s.name || null, kind: 'audio',
    path: path.join(row.dir, s.file), sha256: s.sha256, file: s.file,
  }));
  // the encoded audio as the logger received it (G.722 / G.729 / Opus): archived unchanged beside the audio
  const originals = (job.originals || []).map((o) => ({
    label: String(o.label), role: 'mixed', kind: 'original', path: path.join(row.dir, o.file), name: o.file, sha256: o.sha256,
  }));
  for (const s of [...received, ...originals]) if (!fs.existsSync(s.path)) throw Object.assign(new Error(`staged file missing: ${path.basename(s.path)}`), { permanent: true });
  // hour-files of one side (stream-1.wav, stream-1.002.wav, …) become one WAV so combining and transcription see a call
  const streams = wav.joinParts(received, row.dir);
  const lastChance = row.attempts >= m.failAfterAttempts;
  const notes = [];
  let speechResult = null;
  let transcript = [];
  let catchUp = false;
  let archive = streams;
  let format = 'separate';
  let combined = null;
  let encoding = 'pcm16';

  if (!lastChance) {
    if (job.speechDone) speechResult = job.speech || null;
    else if (m.speechDetection && streams.length) {
      speechResult = await speech.assessStreams(streams, m); // Silero, or energy detection as a fallback
    }
    await stage(row, 'analysed');
    const handedBack = Array.isArray(job.transcript);
    const skipped = !!job.transcriptSkipped;
    // archive now, with no lines yet. The side files stay so a transcription server can add them later.
    catchUp = m.transcription === 'server' && !handedBack && !skipped && streams.length;
    if (handedBack) transcript = job.transcript;
    else if (skipped) {
      transcript = [];
      notes.push(row.last_error || 'archived without a transcript');
    } else if (catchUp) {
      transcript = [];
      notes.push('archived before transcription; a transcription server adds the lines when it catches up');
    } else if (m.transcription !== 'none' && streams.length) {
      transcript = await transcription.transcribe(m.transcription, streams, { recorderId: row.recorder_id, sessionKey: row.session_key, startTime: job.args.startTime });
    }
    await stage(row, 'transcribed');
    if (m.archiveFormat !== 'separate' && streams.length) {
      // sides recorded at different rates (e.g. G.711 and G.722) are brought to the higher one first
      const rates = streams.map((s) => wav.info(s.path).sampleRate);
      const top = Math.max(...rates);
      const same = await Promise.all(streams.map(async (s, i) => {
        if (rates[i] === top) return s;
        const out = path.join(row.dir, `rate-${s.label}.wav`);
        await audioCodec.run(['-i', s.path, '-ar', String(top), '-ac', '1', '-c:a', 'pcm_s16le', out]);
        return { ...s, path: out };
      }));
      combined = combine(same, m.archiveFormat, path.join(row.dir, 'call.wav'));
      if (m.archiveFormat === 'stereo' && streams.length < 2) notes.push('only one side of the call reached the logger: the other channel of the stereo file is silent');
      archive = [{ label: 'call', role: 'mixed', kind: 'audio', path: combined.path, aor: null, name: null }];
      format = m.archiveFormat;
    }
    await stage(row, 'combined');
    // 4. encoding for the archive (Settings → Archiving & speech → archive quality)
    if (m.archiveEncoding && m.archiveEncoding !== 'pcm16') {
      const laws = [...new Set(job.streams.map((s) => s.codec).filter(Boolean))];
      const law = laws.length === 1 && laws[0] === 'pcmu' ? 'mulaw' : 'alaw'; // the call's own law when all sides agree
      archive = await Promise.all(archive.map((s) => audioCodec.encode({ ...s, info: wav.info(s.path) }, m.archiveEncoding, { law, opusKbps: m.opusKbps, dir: row.dir })));
      encoding = m.archiveEncoding;
    }
    await stage(row, 'encoded');
  } else {
    notes.push(`archived as received after ${row.attempts} failed processing attempts: ${row.last_error || 'unknown error'}`);
  }

  const out = await ingestSvc.ingest({
    ...job.args,
    streams: [...archive, ...originals],
    transcript,
    quality: job.quality,
    speech: speechResult,
    archiveFormat: format,
    processing: {
      receivedStreams: received.map((s) => ({ label: s.label, role: s.role, aor: s.aor, name: s.name, sha256: s.sha256, file: path.basename(s.path), codec: (job.streams.find((x) => x.file === s.file || String(x.label) === s.label) || {}).codec || null, rtpSource: (job.streams.find((x) => x.file === s.file || String(x.label) === s.label) || {}).rtpSource || null, srtp: (job.streams.find((x) => x.file === s.file || String(x.label) === s.label) || {}).srtp || null })),
      originals: originals.map((o) => ({ label: o.label, file: o.name, sha256: o.sha256 })),
      combined: combined ? { format, channels: combined.channels, left: combined.left, right: combined.right } : null,
      encoding, codecs: archive.map((s) => ({ label: s.label, codec: s.codec || 'pcm_s16le' })),
      transcription: m.transcription,
      ...(job.transcriptEngine ? { transcriptEngine: job.transcriptEngine } : {}),
      speechDetection: !!speechResult,
      notes,
    },
  });
  await db().query('INSERT INTO ingest_sessions (recorder_id, session_key, recording_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [row.recorder_id, row.session_key, out.id]);
  if (job.transcriptEngine && Array.isArray(job.transcript)) {
    await db().query('UPDATE recordings SET transcript_engine = $2 WHERE id = $1', [out.id, job.transcriptEngine]);
  }
  // Cisco: the call's CDR may have arrived first
  if (job.args.cisco) await require('./cdr').matchRecording(out.id).catch((err) => log.warn({ err: err.message, uuid: out.uuid }, 'CDR match failed'));
  if (catchUp) {
    const transcriptStreams = streams.map((s) => ({ label: String(s.label), role: s.role || 'mixed', file: path.basename(s.path) }));
    await db().query(
      `UPDATE ingest_queue SET state = 'awaiting_transcript', stage = 'transcribe', recording_id = $2,
         transcriber_id = NULL, transcript_claimed_at = NULL, last_error = NULL, payload = $3 WHERE id = $1`,
      [row.id, out.id, { ...job, speech: speechResult, speechDone: true, transcriptStreams, recordingId: out.id }],
    );
    log.info({ session: row.session_key, uuid: out.uuid, sides: transcriptStreams.length }, 'session archived; transcript will follow');
    return out;
  }
  await db().query("UPDATE ingest_queue SET state = 'done', stage = 'archived', recording_id = $2, done_at = now(), last_error = NULL WHERE id = $1", [row.id, out.id]);
  fs.rmSync(row.dir, { recursive: true, force: true });
  log.info({ session: row.session_key, uuid: out.uuid, format, speech: speechResult && speechResult.flag, fallback: lastChance }, 'session processed and archived');
  return out;
}

async function stage(row, s) {
  await db().query('UPDATE ingest_queue SET stage = $2 WHERE id = $1', [row.id, s]);
}

/** Claims and works through due jobs, a few at a time. */
/**
 * @param {{backoff?:boolean, ids?:number[]}} [o] backoff false: no waiting for a quiet server (tests).
 *   ids: only these parked jobs, when due; a failed one goes back to parked (tests sharing a database with a live console)
 */
async function runOnce(log, { backoff = true, ids = null } = {}) {
  // capture first: when this process is running late, one call at a time. A busy CPU still archives several at once,
  // or a backlog of finished calls sits here for hours.
  if (backoff) await contention.waitForRoom();
  const take = backoff && contention.captureReason() ? 1 : PARALLEL;
  const { rows } = await db().query(
    `UPDATE ingest_queue SET state = 'processing', attempts = attempts + 1
     WHERE id IN (SELECT id FROM ingest_queue WHERE ${ids ? "state = 'parked' AND id = ANY($1)" : "state = 'queued'"} AND next_attempt_at <= now()
       ORDER BY (received_at >= now() - interval '1 hour') DESC, id LIMIT ${take} FOR UPDATE SKIP LOCKED)
     RETURNING *`,
    ids ? [ids] : [],
  );
  await Promise.all(rows.map(async (row) => {
    try {
      await processOne(row, log);
    } catch (err) {
      const m = await settings.get('processing');
      // permanent problems (files gone) and calls that already had their last chance stop here
      const failed = err.permanent || row.attempts > m.failAfterAttempts;
      const delay = Math.min(600, 10 * 2 ** Math.min(row.attempts, 6));
      await db().query(
        `UPDATE ingest_queue SET state = $2, last_error = $3, next_attempt_at = now() + ($4 || ' seconds')::interval WHERE id = $1`,
        [row.id, failed ? 'failed' : (ids ? 'parked' : 'queued'), String(err.message).slice(0, 500), String(delay)],
      );
      log[failed ? 'error' : 'warn']({ session: row.session_key, attempt: row.attempts, err: err.message }, failed ? 'recording could not be archived — needs attention' : 'processing failed — will retry');
    }
  }));
  return rows.length;
}

async function stats() {
  const { rows: [s] } = await db().query(
    `SELECT COUNT(*) FILTER (WHERE state IN ('queued', 'processing'))::int AS waiting,
       COUNT(*) FILTER (WHERE state = 'awaiting_transcript')::int AS transcript,
       COUNT(*) FILTER (WHERE state IN ('queued', 'processing') AND received_at < now() - interval '5 minutes')::int AS old,
       COUNT(*) FILTER (WHERE state = 'failed')::int AS failed,
       MIN(received_at) FILTER (WHERE state IN ('queued', 'processing')) AS oldest
     FROM ingest_queue`,
  );
  return s;
}

function start(log) {
  // a console stopped mid-job: those jobs go back in the queue
  db().query("UPDATE ingest_queue SET state = 'queued' WHERE state = 'processing'").catch((err) => log.error({ err: err.message }, 'could not reset processing jobs'));
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      await transcription.releaseWaiting().catch((err) => log.warn({ err: err.message }, 'could not release transcription jobs'));
      // keep going while there is work, then wait for the next tick
      for (let i = 0; i < 50; i++) if (!(await runOnce(log))) break;
    } catch (err) {
      log.error({ err: err.message }, 'processing queue pass failed');
    } finally {
      busy = false;
    }
  }, 1000);
}

/** Done jobs are kept a week (so a logger's late retry is still recognised), then removed. */
async function cleanup() {
  const r = await db().query("DELETE FROM ingest_queue WHERE state = 'done' AND done_at < now() - interval '7 days'");
  return r.rowCount;
}

module.exports = { enqueue, processOne, runOnce, start, stats, cleanup, receivedFiles, processingDir };
