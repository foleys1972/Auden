#!/usr/bin/env node
'use strict';
/**
 * CUCM CDR import and custom fields, end to end, on a temporary CUCM integration (removed at the end):
 *   - CDR file parsing (CUCM flat file: names, types, records; CMR records skipped), IP conversion
 *   - custom field definitions: validation, every source, extract patterns
 *   - two Built-in-Bridge calls recorded by an in-process logger and archived by the console's services;
 *     one CDR arrives after its recording, the other before; both are matched exactly by call leg reference
 *   - what a match adds: who placed the call, direction, both parties, IPs, forwarding, cause, CDR custom fields
 *   - the folder: files moved to processed/ or failed/, status on the integration
 * Test recordings' "archived" / "enriched" audit entries stay (the audit log can't be edited).
 *
 *   node test/metadata/cdr-custom-fields-test.js
 */
process.chdir(require('path').join(__dirname, '..', '..'));
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { Srs } = require('../../recorder/lib/srs');
const dbm = require('../../server/db');
const cdr = require('../../server/services/cdr');
const customFields = require('../../server/services/custom-fields');
const processing = require('../../server/services/processing');
const store = require('../../server/services/archive-store');
const recordings = require('../../server/services/recordings');

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
let fails = 0;
const check = (ok, label, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra !== '' ? ` — ${extra}` : ''}`); if (!ok) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'siprec-cdr-'));
const CDR_DIR = path.join(TMP, 'cdr');
fs.mkdirSync(CDR_DIR);

const COLS = ['cdrRecordType', 'globalCallID_callManagerId', 'globalCallID_callId', 'origLegCallIdentifier', 'dateTimeOrigination', 'origIpAddr',
  'callingPartyNumber', 'origCause_value', 'destLegIdentifier', 'destIpAddr', 'originalCalledPartyNumber', 'finalCalledPartyNumber', 'destCause_value',
  'dateTimeConnect', 'dateTimeDisconnect', 'lastRedirectDn', 'pkid', 'duration', 'origDeviceName', 'destDeviceName', 'huntPilotDN',
  'origIpv4v6Addr', 'destIpv4v6Addr', 'comment'];
const INT = new Set(['cdrRecordType', 'globalCallID_callManagerId', 'globalCallID_callId', 'origLegCallIdentifier', 'dateTimeOrigination', 'origIpAddr',
  'origCause_value', 'destLegIdentifier', 'destIpAddr', 'destCause_value', 'dateTimeConnect', 'dateTimeDisconnect', 'duration']);
function cdrFile(rows) {
  const line = (vals) => vals.map((v, i) => (INT.has(COLS[i]) ? String(v) : `"${String(v).replace(/"/g, '""')}"`)).join(',');
  return [COLS.map((c) => `"${c}"`).join(','), COLS.map((c) => (INT.has(c) ? 'INTEGER' : 'VARCHAR(50)')).join(','), ...rows.map((r) => line(COLS.map((c) => (r[c] ?? (INT.has(c) ? 0 : ''))))) ].join('\r\n');
}

(async () => {
  // 1. parsing
  const sample = cdrFile([
    { cdrRecordType: 1, globalCallID_callId: 77, origLegCallIdentifier: 11, destLegIdentifier: 12, callingPartyNumber: '1000', finalCalledPartyNumber: '2000', pkid: 'p-1', comment: 'a, "quoted" note' },
    { cdrRecordType: 2, globalCallID_callId: 78, pkid: 'cmr-1' },
  ]);
  const parsed = cdr.parse(sample);
  check(parsed.length === 1 && parsed[0].callingPartyNumber === '1000' && parsed[0].comment === 'a, "quoted" note', 'cdr: parses CUCM\'s flat file (names, types, quoted values), skips CMR records');
  check(cdr.ipOf('', '33663168') === '192.168.1.2' && cdr.ipOf('10.1.2.3', '0') === '10.1.2.3', 'cdr: IP addresses from the text column, or the little-endian integer column');
  check(cdr.causeText(16) === '16 (normal call clearing)', 'cdr: Q.850 ending causes in words');

  // 2. definitions
  check(customFields.validate({ key: 'hunt', label: 'Hunt', source: 'cdr', path: 'huntPilotDN' }, 'cisco_cucm').length === 0, 'custom fields: a CDR field on a CUCM integration is valid');
  check(customFields.validate({ key: 'x', label: 'X', source: 'cdr', path: 'a' }, 'sip').length > 0, 'custom fields: a CDR field on an SBC integration is refused');
  check(customFields.validate({ key: '9bad', label: 'X', source: 'cdr', path: 'a', extract: '(' }, 'cisco_cucm').length === 2, 'custom fields: bad keys and patterns are refused');
  const ev = customFields.evaluate([
    { key: 'a', source: 'sip_header', path: 'cisco-guid' }, { key: 'b', source: 'cisco_param', path: 'X-NearEndDevice', extract: '^SEP(.{4})' },
    { key: 'c', source: 'siprec', path: 'caller.name' }, { key: 'd', source: 'cdr', path: 'huntpilotdn' },
  ], ['sip_header', 'cisco_param', 'siprec', 'cdr'], { sipHeaders: [{ 'cisco-guid': ['G-1'] }], ciscoParams: [{ 'x-nearenddevice': 'SEP001122334455' }], siprec: { caller: { name: 'Jane' } }, cdr: { huntPilotDN: '5000' } });
  check(ev.values.a === 'G-1' && ev.values.b === '0011' && ev.values.c === 'Jane' && ev.values.d === '5000', 'custom fields: every source, case-insensitive names, extract pattern', JSON.stringify(ev.values));

  // 3. a temporary CUCM integration with CDR import and custom fields
  await dbm.open(quiet);
  const db = dbm.db();
  const { rows: [logger] } = await db.query("SELECT r.* FROM recorders r JOIN integrations i ON i.id = r.integration_id WHERE r.role = 'logger' AND r.enabled AND i.type = 'cisco_cucm' ORDER BY r.id LIMIT 1");
  const { rows: [integ] } = await db.query(
    `INSERT INTO integrations (name, type, org_unit_id, config, enabled) VALUES ($1, 'cisco_cucm', $2, $3, true) RETURNING *`,
    [`CDR test ${Date.now()}`, logger.org_unit_id, { cdrEnabled: true, cdrFolder: CDR_DIR, cdrAfter: 'Move to the processed folder' }],
  );
  const defs = [
    ['hunt_group', 'Hunt group', 'cdr', 'huntPilotDN', null], ['dialled_prefix', 'Dialled prefix', 'cdr', 'originalCalledPartyNumber', '^(\\d{2})'],
    ['cluster', 'Cluster', 'cisco_param', 'x-nearendclusterid', null], ['guid', 'Cisco GUID', 'sip_header', 'Cisco-Guid', null],
  ];
  for (const [key, label, source, p, extract] of defs) {
    await db.query('INSERT INTO integration_fields (integration_id, key, label, source, path, extract) VALUES ($1,$2,$3,$4,$5,$6)', [integ.id, key, label, source, p, extract]);
  }

  // 4. two BiB calls from an in-process logger
  const srs = new Srs({
    cfg: { sipIp: '127.0.0.1', sipPort: 5196, tcp: true, udp: false, advertiseIp: '127.0.0.1', rtpIp: '127.0.0.1', rtpPortMin: 47900, rtpPortMax: 47919,
      allowedSbcAddresses: ['127.0.0.1'], maxSessions: 10, spoolDir: path.join(TMP, 'spool'), rtpTimeoutSec: 30, maxCallSec: 0, recorderId: 99 },
    log: quiet,
  });
  await srs.start();
  await new Promise((r) => execFile(process.execPath, ['test/siprec-sim/siprec-sim.js', '--target', '127.0.0.1:5196', '--cisco-bib', '--calls', '2', '--duration', '5'], { timeout: 60000 }, r));
  await sleep(6500);
  await srs.stop();
  const sessions = fs.readdirSync(path.join(TMP, 'spool')).map((d) => path.join(TMP, 'spool', d)).filter((d) => fs.existsSync(path.join(d, 'session.json')))
    .map((d) => ({ dir: d, s: JSON.parse(fs.readFileSync(path.join(d, 'session.json'), 'utf8')) }));
  check(sessions.length === 2, 'logger: recorded two Built-in-Bridge calls', sessions.length);

  const made = [];
  const queue = async ({ dir, s }, n) => {
    const up = path.join(TMP, `up-${n}`);
    fs.mkdirSync(up);
    for (const st of s.streams) fs.copyFileSync(path.join(dir, st.file), path.join(up, st.file));
    const job = {
      args: { startTime: s.startTime, endTime: s.endTime, sipCallId: s.sipCallId, callRef: null, defaultOrgUnitId: logger.org_unit_id, integrationId: integ.id,
        identities: s.identities, direction: 'unknown', localParty: s.localParty, remoteParty: s.remoteParty, recorderId: logger.id, siprec: null, sbc: s.sbc,
        cisco: s.cisco, signalling: null, metadataStatus: 'source', channel: 'cisco_bib' },
      quality: { endReason: s.endReason, heldMs: 0, streams: s.streams.map((x) => ({ label: x.label, durationMs: x.durationMs, stats: x.stats })) },
      streams: s.streams.map((x) => ({ file: x.file, label: String(x.label), role: x.role, aor: x.aor, name: x.name, sha256: x.sha256, bytes: x.bytes, codec: x.codec, rtpSource: x.rtpSource })),
    };
    const q = await processing.enqueue(logger, `cdrtest-${Date.now()}-${n}`, up, job, { parked: true }); // only this test runs it, not a live console
    for (let i = 0; i < 5; i++) if (!(await processing.runOnce(quiet, { backoff: false, ids: [q.id] }))) break;
    const { rows: [rec] } = await db.query('SELECT r.* FROM ingest_queue q JOIN recordings r ON r.id = q.recording_id WHERE q.id = $1', [q.id]);
    if (rec) made.push({ rec, q });
    return rec;
  };
  const t = (iso, plus = 0) => Math.floor(new Date(iso).getTime() / 1000) + plus;

  // call A: archived first, then its CDR arrives. An external caller (gateway) called the recorded phone, forwarded from 2000.
  const A = sessions[0].s;
  const recA = await queue(sessions[0], 'a');
  check(recA && recA.custom_fields.cluster === A.cisco.cluster && recA.custom_fields.guid === undefined, 'custom fields: archive-time values (Cisco parameter) stored; absent header leaves no value', JSON.stringify(recA && recA.custom_fields));
  fs.writeFileSync(path.join(CDR_DIR, 'cdr_StandAloneCluster_01_202611081200_1'), cdrFile([{
    cdrRecordType: 1, globalCallID_callManagerId: 1, globalCallID_callId: 9001, origLegCallIdentifier: A.cisco.farRefci, destLegIdentifier: A.cisco.refci,
    dateTimeOrigination: t(A.startTime, -2), dateTimeConnect: t(A.startTime), dateTimeDisconnect: t(A.endTime), duration: 5,
    callingPartyNumber: '+442071234567', originalCalledPartyNumber: '2000', finalCalledPartyNumber: A.cisco.nearAddr, lastRedirectDn: '2000',
    origDeviceName: 'PSTN_GW_LON', destDeviceName: A.cisco.nearDevice, origIpv4v6Addr: '10.20.30.40', destIpAddr: 33663168,
    origCause_value: 0, destCause_value: 16, pkid: `pk-a-${Date.now()}`, huntPilotDN: '5000',
  }, { cdrRecordType: 1, globalCallID_callId: 9002, origLegCallIdentifier: 123, destLegIdentifier: 124, callingPartyNumber: '9', pkid: `pk-x-${Date.now()}` }]));
  fs.writeFileSync(path.join(CDR_DIR, 'cdr_broken_file'), 'this is not a cdr file');
  const st = await cdr.importFolder({ ...integ, cdr_status: {} }, quiet);
  const { rows: [a2] } = await db.query('SELECT * FROM recordings WHERE id = $1', [recA.id]);
  const m = a2.call_meta;
  check(st.files === 1 && st.records === 2 && st.matched === 1 && st.state === 'error' && /broken/.test(st.error), 'folder: read the CDR file (2 records, 1 recorded), refused the broken one', `${st.files} file, ${st.records} records, ${st.matched} matched; ${st.error}`);
  check(fs.existsSync(path.join(CDR_DIR, 'processed', 'cdr_StandAloneCluster_01_202611081200_1')) && fs.existsSync(path.join(CDR_DIR, 'failed', 'cdr_broken_file')), 'folder: files moved to processed/ and failed/');
  check(a2.cdr_record_id && a2.direction === 'inbound' && m.recorded_party === 1 && m.direction_id === 'inbound', 'match (CDR after recording): the recorded phone was called — inbound, recorded party 1');
  check(m.source_caller_id === '+442071234567' && m.destination_caller_id === A.cisco.nearAddr && m.source_device === 'PSTN_GW_LON' && m.destination_device === A.cisco.nearDevice,
    'match: calling and called parties and devices from the CDR');
  check(m.source_ip === '10.20.30.40' && m.destination_ip === '192.168.1.2' && !m.notAvailable.destination_ip, 'match: both IP addresses (text and integer columns)');
  check(m.referred_by === '2000' && m.refer_to === A.cisco.nearAddr && m.cause_id.includes('normal call clearing') && m.cdr.huntPilot === '5000', 'match: forwarding, ending cause, hunt pilot', `${m.referred_by} → ${m.refer_to}; ${m.cause_id}`);
  check(a2.custom_fields.hunt_group === '5000' && a2.custom_fields.dialled_prefix === '20' && a2.custom_fields.cluster === A.cisco.cluster && a2.metadata_status === 'enriched',
    'custom fields: CDR values added beside the archive-time ones; the recording is enriched', JSON.stringify(a2.custom_fields));
  const { rows: [en] } = await db.query('SELECT match_rule FROM recording_enrichments WHERE recording_id = $1 AND cdr_record_id = $2', [recA.id, a2.cdr_record_id]);
  check(en && en.match_rule === 'cdr destLegIdentifier', 'match: recorded as an enrichment, by which leg', en && en.match_rule);
  const { rows: found } = await db.query("SELECT id FROM recordings WHERE custom_fields->>'hunt_group' ILIKE $1", ['%500%']);
  check(found.some((x) => String(x.id) === String(recA.id)), 'search: found by a custom field value');

  // call B: its CDR arrives first (recorded phone placed an internal call), then the recording
  const B = sessions[1].s;
  fs.writeFileSync(path.join(CDR_DIR, 'cdr_StandAloneCluster_01_202611081201_2'), cdrFile([{
    cdrRecordType: 1, globalCallID_callId: 9003, origLegCallIdentifier: B.cisco.refci, destLegIdentifier: B.cisco.farRefci,
    dateTimeOrigination: t(B.startTime, -1), dateTimeConnect: t(B.startTime), dateTimeDisconnect: t(B.endTime), duration: 5,
    callingPartyNumber: B.cisco.nearAddr, originalCalledPartyNumber: B.cisco.farAddr, finalCalledPartyNumber: B.cisco.farAddr,
    origDeviceName: B.cisco.nearDevice, destDeviceName: B.cisco.farDevice, origCause_value: 16, destCause_value: 0, pkid: `pk-b-${Date.now()}`,
  }]));
  const st2 = await cdr.importFolder({ ...integ, cdr_status: {} }, quiet);
  check(st2.records === 1 && st2.matched === 0, 'CDR before recording: stored, nothing to match yet');
  const recB = await queue(sessions[1], 'b');
  const { rows: [b2] } = await db.query('SELECT * FROM recordings WHERE id = $1', [recB.id]);
  check(b2.cdr_record_id && b2.call_meta.recorded_party === 0 && b2.direction === 'internal' && b2.call_meta.source_caller_id === B.cisco.nearAddr,
    'match (CDR before recording): matched when the recording was archived — recorded phone placed an internal call');

  // clean up
  for (const { rec, q } of made) {
    for (const tname of ['recording_streams', 'recording_participants', 'transcript_segments', 'ingest_sessions', 'recording_enrichments']) await db.query(`DELETE FROM ${tname} WHERE recording_id = $1`, [rec.id]);
    await db.query('DELETE FROM ingest_queue WHERE id = $1', [q.id]);
    await db.query('DELETE FROM recordings WHERE id = $1', [rec.id]);
    await store.removeTree(rec.archive_key).catch(() => {});
    recordings.dropReplayCache(rec.uuid);
  }
  await db.query("DELETE FROM ingest_queue WHERE session_key LIKE 'cdrtest-%'");
  await db.query('DELETE FROM integrations WHERE id = $1', [integ.id]); // fields and CDR rows go with it
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(fails ? `\n${fails} failed` : '\nall passed');
  process.exit(fails ? 1 : 0);
})().catch(async (err) => {
  console.error(err);
  // a crash leaves parked jobs: remove them and their files, or they would show as recordings waiting to be archived
  try {
    const db = require('../../server/db').db();
    const { rows } = await db.query("DELETE FROM ingest_queue WHERE session_key LIKE 'cdrtest-%' AND state = 'parked' RETURNING dir");
    for (const r of rows) if (r.dir) fs.rmSync(r.dir, { recursive: true, force: true });
  } catch { /* database not open */ }
  process.exit(2);
});
