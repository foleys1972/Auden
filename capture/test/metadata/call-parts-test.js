#!/usr/bin/env node
'use strict';
/**
 * A call moved between loggers is one call in search, replay, download and export (services/call-parts.js), against
 * the console database (test rows are removed afterwards):
 *   1. joining: two stereo parts that overlap (planned move) play back to back with the overlap trimmed; a gap
 *      (failover) is silence; the result is as long as the call
 *   2. linking: parts with move markers share a call group whichever arrives first; a recording with the same
 *      Call-ID but no marker (e.g. a 2N copy) is left alone
 *   3. search lists the call once, with the whole call's start, end, duration and its number of parts
 *   4. the recording shows every part on the call's timeline; replay builds one file from both parts, hash-checked
 *   5. an export of one part brings the whole call: a call folder with each part as archived plus call-joined.wav
 *
 *   node test/metadata/call-parts-test.js
 */
process.chdir(require('path').join(__dirname, '..', '..'));
const fs = require('fs');
const os = require('os');
const path = require('path');
const dbm = require('../../server/db');
const access = require('../../server/services/access');
const ingest = require('../../server/services/ingest');
const recordings = require('../../server/services/recordings');
const exportsSvc = require('../../server/services/exports');
const callParts = require('../../server/services/call-parts');
const store = require('../../server/services/archive-store');
const wav = require('../../server/services/wav');
const paths = require('../../server/paths');

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
let fails = 0;
const check = (ok, label, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra !== '' ? ` — ${extra}` : ''}`); if (!ok) fails++; };
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'siprec-parts-'));
const RATE = 8000;

/** A WAV with a constant sample value per channel, so every output sample says which part it came from. */
function wavOf(file, seconds, values) {
  const ch = values.length;
  const frames = Math.round(seconds * RATE);
  const data = Buffer.alloc(frames * ch * 2);
  for (let f = 0; f < frames; f++) values.forEach((v, c) => data.writeInt16LE(v, (f * ch + c) * 2));
  fs.writeFileSync(file, Buffer.concat([wav.header(data.length, RATE, ch), data]));
  return file;
}
const sampleAt = (file, sec, channel = 0) => {
  const i = wav.info(file);
  const fd = fs.openSync(file, 'r');
  const b = Buffer.alloc(2);
  fs.readSync(fd, b, 0, 2, i.dataOffset + (Math.round(sec * i.sampleRate) * i.channels + channel) * 2);
  fs.closeSync(fd);
  return b.readInt16LE(0);
};

(async () => {
  // ------------------------------------------------------------------ 1. joining
  const t0 = Date.UTC(2026, 10, 13, 9, 0, 0);
  const a = wavOf(path.join(TMP, 'a.wav'), 3, [100, 200]);
  const b = wavOf(path.join(TMP, 'b.wav'), 3, [300, 400]);
  const out = path.join(TMP, 'joined.wav');
  const j = await callParts.join([{ file: a, startMs: t0 }, { file: b, startMs: t0 + 2500 }], out);
  const len = wav.info(out).durationMs;
  check(len === 5500, 'overlap: the joined call is as long as the call (3 s + 3 s starting at 2.5 s)', `${len} ms`);
  check(sampleAt(out, 1) === 100 && sampleAt(out, 1, 1) === 200 && sampleAt(out, 2.9) === 100 && sampleAt(out, 3.1) === 300 && sampleAt(out, 5.4, 1) === 400,
    'overlap: part 1 plays to its end, then part 2 from where part 1 stopped (left and right kept)');
  check(j.joins[0].overlapMs === 500 && j.joins[0].gapMs === 0, 'overlap: the join is reported (0.5 s trimmed)', JSON.stringify(j.joins));
  const out2 = path.join(TMP, 'gap.wav');
  const j2 = await callParts.join([{ file: a, startMs: t0 }, { file: b, startMs: t0 + 4000 }], out2);
  check(wav.info(out2).durationMs === 7000 && sampleAt(out2, 3.5) === 0 && sampleAt(out2, 4.5) === 300 && j2.joins[0].gapMs === 1000,
    'gap (failover): the missing second is silence and part 2 starts at its own time', JSON.stringify(j2.joins));

  // ------------------------------------------------------------------ 2-5. against the console
  await dbm.open(quiet);
  const db = dbm.db();
  const made = [];
  const callId = `parts-test-${Date.now().toString(36)}@bt-turret-sim`;
  const { rows: [user] } = await db.query("SELECT * FROM users WHERE username = 'smoketest'");
  const { rows: loggers } = await db.query("SELECT id FROM recorders WHERE role = 'logger' ORDER BY id LIMIT 3");
  const { rows: [integ] } = await db.query("SELECT * FROM integrations WHERE type IN ('sip', 'bt_siprec') ORDER BY id LIMIT 1");
  let exportId = null;
  try {
    if (loggers.length < 3 || !integ || !user) throw new Error('needs the lab console data: three loggers, a SIPREC integration and the smoketest user');
    const [L1, L2, L3] = loggers.map((x) => Number(x.id));
    const part = async (startMs, seconds, values, extra) => {
      const local = wavOf(path.join(TMP, `p${made.length}-1.wav`), seconds, [values[0]]);
      const remote = wavOf(path.join(TMP, `p${made.length}-2.wav`), seconds, [values[1]]);
      const r = await ingest.ingest({
        startTime: new Date(startMs).toISOString(), endTime: new Date(startMs + seconds * 1000).toISOString(),
        streams: [{ path: local, label: '1', role: 'local' }, { path: remote, label: '2', role: 'remote' }],
        integrationId: integ.id, sipCallId: callId, direction: 'outbound', localParty: 'Line 1111', remoteParty: '2222',
        processing: { receivedStreams: [] }, quality: { endReason: extra.endReason, streams: [] }, ...extra,
      });
      made.push(r.id);
      return r.id;
    };
    const start = Date.now() - 3600 * 1000;
    // the second part arrives first (as when the old logger uploads late)
    const p2 = await part(start + 2500, 3, [300, 400], { recorderId: L2, takeover: { fromLogger: L1, at: new Date(start + 2500).toISOString(), planned: true }, endReason: 'bye' });
    const p1 = await part(start, 3, [100, 200], { recorderId: L1, movedTo: { logger: L2, at: new Date(start + 3000).toISOString() }, endReason: 'moved' });
    const decoy = await part(start + 100, 3, [500, 600], { recorderId: L3, endReason: 'no audio for 30 s (BYE never arrived)' }); // same Call-ID, no marker
    const { rows } = await db.query('SELECT id, call_group FROM recordings WHERE id = ANY($1::bigint[])', [[p1, p2, decoy]]);
    const g = (id) => (rows.find((x) => Number(x.id) === id) || {}).call_group;
    check(g(p1) && g(p1) === g(p2), 'linking: both parts share one call group (the later part arrived first)', `${g(p1)} / ${g(p2)}`);
    check(!g(decoy), 'linking: a recording with the same Call-ID but no move marker (a 2N copy) stays apart');

    const acc = await access.load(user.id);
    const res = await recordings.search(user, acc, { callRef: callId });
    const row = res.rows.find((x) => [p1, p2].includes(Number(x.id)));
    check(res.total === 2 && res.rows.length === 2, 'search: the moved call is one row (plus the separate copy)', `${res.total} rows`);
    check(row && Number(row.id) === p1 && row.parts === 2 && Number(row.duration_ms) === 5500 && new Date(row.start_time).getTime() === start,
      'search: the row is the first part, with the whole call\'s start, duration and "2 parts"', row ? `${row.parts} parts, ${row.duration_ms} ms` : 'missing');

    const detail = await recordings.get(acc, p2);
    check(detail.call && detail.call.parts.length === 2 && detail.call.parts[1].offsetMs === 2500 && detail.call.durationMs === 5500,
      'recording: either part shows the whole call with each part on its timeline', detail.call ? detail.call.parts.map((p) => `${p.index}@${p.offsetMs}`).join(', ') : 'no call');
    const play = await recordings.replayCallFile(detail, true);
    check(play && play.file && wav.info(play.file).durationMs === 5500 && sampleAt(play.file, 1) === 100 && sampleAt(play.file, 4, 1) === 400,
      'replay: one stereo file of the whole call, built from both parts after their hashes were checked', play && (play.error || `${wav.info(play.file).durationMs} ms`));

    // export one part: the whole call comes
    const { rows: [ex] } = await db.query(
      `INSERT INTO exports (requested_by, reason, recording_ids, include_transcripts, encrypted, approval_status)
       VALUES ($1, 'call parts test', $2, true, false, 'not_required') RETURNING id, uuid`, [user.id, [p1, p2]],
    );
    exportId = ex.id;
    await exportsSvc.build(ex.id, '');
    const { rows: [done] } = await db.query('SELECT status, error, file_key FROM exports WHERE id = $1', [ex.id]);
    check(done.status === 'ready', 'export: built', done.error || done.status);
    if (done.status === 'ready') {
      const AdmZip = require('adm-zip');
      const zip = new AdmZip(path.join(paths.exportsDir(), done.file_key));
      const names = zip.getEntries().map((e) => e.entryName);
      const manifest = JSON.parse(zip.readAsText('manifest.json'));
      const call = manifest.calls && manifest.calls[0];
      check(call && call.parts.length === 2 && names.includes(call.joined.path) && call.joined.derived, 'export: one call folder with the joined call, marked as derived', call ? call.joined.path : 'no call');
      check(call && call.parts.every((p) => names.some((n) => n.startsWith(`${p.folder}/`) && /\.wav$/.test(n))), 'export: each part in its own part-N folder, exactly as archived');
      const joinedFile = path.join(TMP, 'from-export.wav');
      fs.writeFileSync(joinedFile, zip.readFile(call.joined.path));
      check(wav.info(joinedFile).durationMs === 5500 && require('crypto').createHash('sha256').update(fs.readFileSync(joinedFile)).digest('hex') === call.joined.sha256,
        'export: the joined call is the whole call and matches the hash in the manifest');
    }
  } catch (err) {
    check(false, 'test ran', err.message);
  } finally {
    if (exportId) {
      const { rows: [e] } = await db.query('DELETE FROM exports WHERE id = $1 RETURNING file_key', [exportId]);
      if (e && e.file_key) fs.rmSync(path.join(paths.exportsDir(), e.file_key), { force: true });
    }
    for (const id of made) {
      const { rows: [r] } = await db.query('SELECT uuid, archive_key FROM recordings WHERE id = $1', [id]);
      for (const t of ['recording_streams', 'recording_participants', 'transcript_segments', 'ingest_sessions', 'legal_hold_items']) await db.query(`DELETE FROM ${t} WHERE recording_id = $1`, [id]);
      await db.query('DELETE FROM recordings WHERE id = $1', [id]);
      if (r) { await store.removeTree(r.archive_key).catch(() => {}); recordings.dropReplayCache(r.uuid); }
    }
    fs.rmSync(TMP, { recursive: true, force: true });
  }
  console.log(fails ? `\n${fails} failed` : '\nall passed');
  process.exit(fails ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(2); });
