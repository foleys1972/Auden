#!/usr/bin/env node
'use strict';
/**
 * Call metadata (Verba field names) end to end, without restarting anything:
 *   1. a logger (in this process) records a Cisco Built-in-Bridge call from the call simulator, and keeps each
 *      leg's SIP details, the codec and where the audio came from
 *   2. the session is queued as the upload route does, processed and archived by the console's services
 *   3. the stored call metadata, the manifest copy and the search by Cisco identifiers are checked
 *   4. SIPREC mapping and the "not available" reasons, from the builder directly
 * The test recording is removed at the end (its "archived" audit entry stays: the audit log can't be edited).
 *
 *   node test/metadata/call-metadata-test.js
 */
process.chdir(require('path').join(__dirname, '..', '..'));
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { Srs } = require('../../recorder/lib/srs');
const dbm = require('../../server/db');
const processing = require('../../server/services/processing');
const callMeta = require('../../server/services/call-meta');
const store = require('../../server/services/archive-store');
const recordings = require('../../server/services/recordings');

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
let fails = 0;
const check = (ok, label, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra !== '' ? ` — ${extra}` : ''}`); if (!ok) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'siprec-callmeta-'));

(async () => {
  // 1. record a BiB call
  const srs = new Srs({
    cfg: { sipIp: '127.0.0.1', sipPort: 5195, tcp: true, udp: false, advertiseIp: '127.0.0.1', rtpIp: '127.0.0.1', rtpPortMin: 47800, rtpPortMax: 47819,
      allowedSbcAddresses: ['127.0.0.1'], maxSessions: 10, spoolDir: path.join(TMP, 'spool'), rtpTimeoutSec: 30, maxCallSec: 0, recorderId: 99 },
    log: quiet,
  });
  await srs.start();
  await new Promise((r) => execFile(process.execPath, ['test/siprec-sim/siprec-sim.js', '--target', '127.0.0.1:5195', '--cisco-bib', '--calls', '1', '--duration', '6'], { timeout: 60000 }, r));
  await sleep(6500); // a session closes shortly after its last leg
  await srs.stop();
  const dir = fs.readdirSync(path.join(TMP, 'spool')).map((d) => path.join(TMP, 'spool', d)).find((d) => fs.existsSync(path.join(d, 'session.json')));
  const session = JSON.parse(fs.readFileSync(path.join(dir, 'session.json'), 'utf8'));
  const legs = (session.cisco && session.cisco.legs) || {};
  check(legs.near && legs.far && legs.near.callId && legs.far.callId && legs.near.callId !== legs.far.callId, 'logger: keeps both legs\' SIP Call-IDs', `${legs.near && legs.near.callId} | ${legs.far && legs.far.callId}`);
  check(legs.near && legs.near.fromParams['x-refci'] && legs.near.fromParams['x-nearenddevice'] && legs.near.sdp && legs.near.sdp.media[0].codecs.length, 'logger: keeps every Cisco x- parameter and the SDP');
  check(session.streams.every((s) => /^127\.0\.0\.1:\d+$/.test(s.rtpSource || '') && ['pcma', 'pcmu'].includes(s.codec)), 'logger: records where each stream\'s audio came from, and its codec', session.streams.map((s) => `${s.label} ${s.rtpSource} ${s.codec}`).join(', '));

  // 2. queue and archive it as the console would
  await dbm.open(quiet);
  const db = dbm.db();
  const { rows: [logger] } = await db.query("SELECT r.* FROM recorders r JOIN integrations i ON i.id = r.integration_id WHERE r.role = 'logger' AND r.enabled AND i.type = 'cisco_cucm' ORDER BY r.id LIMIT 1");
  const up = path.join(TMP, 'upload');
  fs.mkdirSync(up);
  for (const s of session.streams) fs.copyFileSync(path.join(dir, s.file), path.join(up, s.file));
  const key = `callmeta-test-${Date.now()}`;
  const job = {
    args: {
      startTime: session.startTime, endTime: session.endTime, sipCallId: session.sipCallId, callRef: null,
      defaultOrgUnitId: logger.org_unit_id, integrationId: logger.integration_id, identities: session.identities, direction: 'unknown',
      localParty: session.localParty, remoteParty: session.remoteParty, recorderId: logger.id, siprec: null, sbc: session.sbc,
      cisco: session.cisco, signalling: null, metadataStatus: 'source', channel: 'cisco_bib',
    },
    quality: { endReason: session.endReason, heldMs: session.heldMs || 0, streams: session.streams.map((s) => ({ label: s.label, durationMs: s.durationMs, stats: s.stats })) },
    streams: session.streams.map((s) => ({ file: s.file, label: String(s.label), role: s.role, aor: s.aor, name: s.name, sha256: s.sha256, bytes: s.bytes, codec: s.codec, rtpSource: s.rtpSource })),
  };
  const q = await processing.enqueue(logger, key, up, job, { parked: true }); // only this test runs it, not a live console
  for (let i = 0; i < 5; i++) if (!(await processing.runOnce(quiet, { backoff: false, ids: [q.id] }))) break;
  const { rows: [rec] } = await db.query('SELECT r.* FROM ingest_queue q JOIN recordings r ON r.id = q.recording_id WHERE q.id = $1', [q.id]);
  const m = rec && rec.call_meta;
  check(!!m, 'console: call metadata stored with the recording', rec ? rec.uuid : 'not archived');
  if (m) {
    const c = session.cisco;
    check(m.id === rec.uuid && m.modality_id === 'voice' && m.signaling_id.includes('Built-in-Bridge'), 'meta: id, modality, signalling');
    check(m.native_call_id === legs.near.callId && m.native_id === `${legs.near.callId}|${legs.far.callId}`, 'meta: native Call-IDs from both legs');
    check(m.cisco_id_nearend === c.refci && m.cisco_id_farend === c.farRefci && m.cluster_id === c.cluster, 'meta: Cisco near-end and far-end call references and cluster');
    check(m.platform_call_id === `${c.cluster}:${[c.refci, c.farRefci].sort().join('-')}`, 'meta: platform call id relates both parties\' recordings', m.platform_call_id);
    check(m.source_device === c.nearDevice && m.destination_device === c.farDevice && m.source_eth === callMeta.macOf(c.nearDevice) && /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(m.destination_eth || ''),
      'meta: devices, and MAC addresses from the SEP device names', `${m.source_eth} / ${m.destination_eth}`);
    check(m.source_ip === '127.0.0.1' && m.destination_ip === null && /forks/.test(m.notAvailable.destination_ip), 'meta: the recorded phone\'s media IP; the far end\'s is explained as not visible');
    check(m.source_caller_id === c.nearAddr && m.destination_caller_id === c.farAddr && m.recorded_cid === c.nearAddr, 'meta: numbers of both parties and the recorded party');
    check(m.direction_id === 'internal' && m.conference === false && /CDR or JTAPI/.test(m.notAvailable.recorded_party), 'meta: phone-to-phone is internal; who placed the call is explained as not signalled');
    check(/^\d{4}\.\d{2}\.\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/.test(m.start_time) && /PCM[AU]/.test(m.audio_codec_id) && m.cause_id === 'bye' && m.location, 'meta: Verba time format, codec, ending reason, recording server', `${m.start_time} · ${m.audio_codec_id} · ${m.location}`);
    check(typeof m.silence_percent === 'number' && typeof m.crosstalk_percent === 'number' && typeof m.longest_silence_length === 'number', 'meta: silence, crosstalk and longest silence from the speech analysis',
      `${m.silence_percent}% silence, ${m.crosstalk_percent}% crosstalk, ${m.longest_silence_length} s`);
    check(m.secondary === 0 && m.notAvailable.cisco_guid && m.notAvailable.ms_conversation_id, 'meta: empty fields carry a reason');
    const manifest = JSON.parse(fs.readFileSync(await store.abs(`${rec.archive_key}/metadata.json`), 'utf8'));
    check(manifest.callMetadata && manifest.callMetadata.native_call_id === m.native_call_id && manifest.cisco && manifest.cisco.legs, 'archive: the manifest holds the call metadata and the raw Cisco leg details');
    const { rows: found } = await db.query("SELECT id FROM recordings WHERE call_meta @> jsonb_build_object('cisco_id_nearend', $1::text)", [c.refci]);
    check(found.some((x) => String(x.id) === String(rec.id)), 'search: found by its Cisco call reference');
  }

  // 4. SIPREC mapping (builder only)
  const s2 = callMeta.build({
    r: { siprec: { caller: { aor: 'sip:+442071234567@sbc', name: 'Jane Trader' }, callee: { aor: 'sip:+12125550100@sbc', name: null }, recordingSessionId: 'rs1' },
      sipCallId: 'orig-call@sbc', direction: 'outbound', sbc: '10.0.0.5', signalling: { callId: 'siprec-leg@sbc', headers: { 'session-id': ['abc123'] } },
      processing: { receivedStreams: [{ label: '1', codec: 'pcma' }, { label: '2', codec: 'pcma' }] } },
    uuid: 'u-1', start: new Date('2026-11-08T10:00:00Z'), end: new Date('2026-11-08T10:01:00Z'), pl: { orgUnitId: 1 },
    trader: { id: 7, login: 'jtrader', display_name: 'Jane Trader' }, farPerson: null, recorder: { id: 1, name: 'lab-recorder-1', org_unit_id: 1, status: {} },
    q: { endReason: 'bye', speech: { conversation: { silencePct: 20, crosstalkPct: 1, longestSilenceSec: 4 } } },
  });
  check(s2.signaling_id === 'SIPREC' && s2.source_caller_id === '+442071234567' && s2.source_name === 'Jane Trader' && s2.destination_caller_id === '+12125550100'
    && s2.native_call_id === 'orig-call@sbc' && s2.session_id === 'abc123' && s2.agent_id === 'jtrader' && s2.direction_id === 'outbound' && s2.sbc_ip === '10.0.0.5',
  'SIPREC: parties from the SIPREC metadata, ids, session, agent and SBC');
  check(s2.notAvailable.source_device && s2.notAvailable.source_ip && s2.start_time === '2026.11.08 10:00:00.000', 'SIPREC: Cisco-only and party-IP fields explained; Verba time');

  // clean up
  if (rec) {
    for (const t of ['recording_streams', 'recording_participants', 'transcript_segments', 'ingest_sessions']) await db.query(`DELETE FROM ${t} WHERE recording_id = $1`, [rec.id]);
    await db.query('DELETE FROM ingest_queue WHERE id = $1', [q.id]);
    await db.query('DELETE FROM recordings WHERE id = $1', [rec.id]);
    await store.removeTree(rec.archive_key).catch(() => {});
    recordings.dropReplayCache(rec.uuid);
  } else {
    await db.query('DELETE FROM ingest_queue WHERE id = $1', [q.id]);
  }
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(fails ? `\n${fails} failed` : '\nall passed');
  process.exit(fails ? 1 : 0);
})().catch(async (err) => {
  console.error(err);
  // a crash leaves parked jobs: remove them and their files, or they would show as recordings waiting to be archived
  try {
    const db = require('../../server/db').db();
    const { rows } = await db.query("DELETE FROM ingest_queue WHERE session_key LIKE 'callmeta-test-%' AND state = 'parked' RETURNING dir");
    for (const r of rows) if (r.dir) fs.rmSync(r.dir, { recursive: true, force: true });
  } catch { /* database not open */ }
  process.exit(2);
});
