#!/usr/bin/env node
'use strict';
/**
 * Transcription server: whisper.cpp JSON becomes transcript lines, and a call set to "Transcription server"
 * is archived straight away (so it can be searched) and the side files stay until a transcription server
 * posts the lines. The posted lines are rolled back. The test recording is removed at the end.
 *
 *   node test/processing/transcription-test.js
 */
process.chdir(require('path').join(__dirname, '..', '..'));
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const dbm = require('../../server/db');
const store = require('../../server/services/archive-store');
const wav = require('../../server/services/wav');
const settings = require('../../server/services/settings');
const processing = require('../../server/services/processing');
const transcription = require('../../server/services/transcription');
const { parseWhisper } = require('../../transcriber/lib/whisper');

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
let fails = 0;
const check = (ok, label, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra !== '' ? ` — ${extra}` : ''}`); if (!ok) fails++; };

const sample = {
  transcription: [
    { timestamps: { from: '00:00:00,000', to: '00:00:01,240' }, offsets: { from: 0, to: 1240 }, text: ' Buy fifty million. ' },
    { timestamps: { from: '00:00:01,240', to: '00:00:02,000' }, offsets: { from: 1240, to: 2000 }, text: ' [BLANK_AUDIO]' },
    { timestamps: { from: '00:00:02,000', to: '00:00:03,500' }, text: '  Done.  ' },
    { text: 'no time' },
  ],
};

const lines = parseWhisper(sample, { label: '1', role: 'local' });
check(lines.length === 2 && lines[0].text === 'Buy fifty million.' && lines[0].startMs === 0 && lines[0].endMs === 1240 && lines[0].speaker === 'Local' && lines[0].streamLabel === '1',
  'whisper: keeps the spoken lines, drops blank audio and lines with no time');
check(lines[1].startMs === 2000 && lines[1].endMs === 3500 && lines[1].text === 'Done.', 'whisper: a timestamp without offsets is still a line');
check(parseWhisper(sample, { label: '2', role: 'remote' })[0].speaker === 'Remote', 'whisper: the side names the speaker');
check(parseWhisper({}, { label: '1', role: 'mixed' }).length === 0, 'whisper: an empty result is no lines');

(async () => {
  await dbm.open(quiet);
  const db = dbm.db();
  const realGet = settings.get;
  settings.get = async (s) => (s === 'processing' ? { ...(await realGet('processing')), transcription: 'server', speechDetection: true, speechEngine: 'energy', archiveFormat: 'separate' } : realGet(s));
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'siprec-transcript-'));
  let jobId = null;
  let dir = null;
  try {
    const { rows: [logger] } = await db.query("SELECT * FROM recorders WHERE role = 'logger' AND enabled ORDER BY id LIMIT 1");
    if (!logger) { console.log('SKIP  queue checks — no logger is registered'); process.exit(fails ? 1 : 0); }
    const samples = Math.round(0.4 * 8000);
    const data = Buffer.alloc(samples * 2);
    const file = path.join(TMP, 'side.wav');
    fs.writeFileSync(file, Buffer.concat([wav.header(data.length, 8000, 1), data]));
    const up = path.join(TMP, 'upload');
    fs.mkdirSync(up);
    fs.copyFileSync(file, path.join(up, 'stream-1.wav'));
    const key = `transcript-test-${crypto.randomBytes(4).toString('hex')}`;
    const payload = {
      args: {
        startTime: new Date(Date.now() - 400).toISOString(), endTime: new Date().toISOString(), sipCallId: `${key}@test`, callRef: null,
        defaultOrgUnitId: logger.org_unit_id, integrationId: logger.integration_id, identities: [], direction: 'internal',
        localParty: 'Test', remoteParty: 'Test', recorderId: logger.id, siprec: null, metadataStatus: 'siprec_only', channel: 'siprec',
      },
      quality: { endReason: 'bye', heldMs: 0, streams: [{ label: '1', durationMs: 400, stats: { received: 20, lost: 0, foreign: 0, joinMs: 0, firstPacketMs: 20 } }] },
      streams: [{ file: 'stream-1.wav', label: '1', role: 'local', aor: 'sip:1@test', name: 'Test', sha256: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'), bytes: fs.statSync(file).size }],
    };
    const q = await processing.enqueue(logger, key, up, payload, { parked: true });
    jobId = q.id;
    dir = q.dir;
    await processing.runOnce(quiet, { backoff: false, ids: [q.id] });
    const { rows: [parked] } = await db.query('SELECT state, stage, payload, dir, recording_id FROM ingest_queue WHERE id = $1', [q.id]);
    const side = path.join(parked.dir, 'stream-1.wav');
    const { rows: [archived] } = parked.recording_id
      ? await db.query(`SELECT status, local_party, search_tsv @@ plainto_tsquery('simple', 'Test') AS found FROM recordings WHERE id = $1`, [parked.recording_id])
      : { rows: [] };
    check(parked.state === 'awaiting_transcript' && parked.stage === 'transcribe' && parked.recording_id && archived && archived.status === 'archived' && archived.found === true && parked.payload.speechDone === true && fs.existsSync(side),
      'queue: the call is archived and searchable, and its audio stays for transcription', `${parked.state} ${parked.stage} ${archived && archived.status}`);
    check(parked.payload.transcriptStreams && parked.payload.transcriptStreams[0].file === 'stream-1.wav' && parked.payload.transcriptStreams[0].role === 'local',
      'queue: the server is told which side file to read');

    const client = await db.connect();
    try {
      await client.query('BEGIN');
      const { rows: [node] } = await client.query(
        `INSERT INTO recorders (name, org_unit_id, role, token_hash, token_hint, mode)
         VALUES ($1, $2, 'oversight', 'aa', 'test', 'active') RETURNING *`,
        [`transcript-test-${crypto.randomBytes(3).toString('hex')}`, logger.org_unit_id],
      );
      const jobs = await transcription.claim(node, 1, client, q.id);
      check(jobs.length === 1 && jobs[0].id === Number(q.id) && jobs[0].streams[0].file === 'stream-1.wav',
        'claim: the transcription server is given the waiting call');
      const audio = await transcription.audioPath(node, q.id, jobs[0].streams[0].file, client);
      check(audio === side, 'audio: the server can read only that call’s side file');
      check(await transcription.audioPath(node, q.id, '../server/db.js', client) === null, 'audio: a path outside the call is refused');
      const posted = await transcription.complete(node, q.id, { segments: lines.concat([{ text: '   ', startMs: 0, endMs: 1, streamLabel: '1' }]) }, client);
      const { rows: [done] } = await client.query(
        `SELECT q.state, q.stage, q.payload, r.search_tsv @@ plainto_tsquery('english', 'fifty') AS found
         FROM ingest_queue q JOIN recordings r ON r.id = q.recording_id WHERE q.id = $1`, [q.id],
      );
      check(posted.segments === 2 && done.state === 'done' && done.stage === 'archived' && done.found === true && done.payload.transcript[0].text === 'Buy fifty million.',
        'result: the lines are on the archived call and it can be found by them', done && `${done.state} found=${done.found}`);
      let twice = null;
      try { twice = await transcription.complete(node, q.id, { error: 'whisper exited 1' }, client); } catch (err) { twice = err; }
      check(twice instanceof Error && /not found/.test(twice.message), 'result: a call already handed back is not claimed twice', twice && twice.message);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
    const { rows: [still] } = await db.query('SELECT state FROM ingest_queue WHERE id = $1', [q.id]);
    check(still && still.state === 'awaiting_transcript', 'result: rolling back leaves the transcript off the archived call');
  } finally {
    settings.get = realGet;
    if (jobId) {
      const { rows: [gone] } = await db.query('SELECT recording_id FROM ingest_queue WHERE id = $1', [jobId]);
      const recId = gone && gone.recording_id;
      if (recId) {
        const { rows: [rec] } = await db.query('SELECT archive_key FROM recordings WHERE id = $1', [recId]);
        for (const t of ['legal_hold_items', 'recording_streams', 'recording_participants', 'transcript_segments', 'ingest_sessions']) {
          await db.query(`DELETE FROM ${t} WHERE recording_id = $1`, [recId]).catch(() => {});
        }
        await db.query('DELETE FROM ingest_queue WHERE id = $1', [jobId]).catch(() => {});
        await db.query('DELETE FROM recordings WHERE id = $1', [recId]).catch(() => {});
        if (rec && rec.archive_key) await store.removeTree(rec.archive_key).catch(() => {});
      } else await db.query('DELETE FROM ingest_queue WHERE id = $1', [jobId]).catch(() => {});
    }
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(TMP, { recursive: true, force: true });
    await dbm.close();
  }
  process.exit(fails ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(1); });
