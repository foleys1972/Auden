#!/usr/bin/env node
'use strict';
/**
 * BT IPTrade SIPREC (turrets / TPO), no console needed:
 *   1. parsing: every iptrade field of a complete, a partial (UPDATE) and a BYE body is captured; merging keeps
 *      the history; IPTrade codes are decoded; the user and turret become identities; the direction is read
 *   2. the SIPREC payload parser keeps the metadata of a ONE-stream (mixed mode) SDP (it used to reject it)
 *   3. a logger records a simulated BT turret call in separated mode (two streams) and in mixed mode (one stream,
 *      a second call joining and leaving): session.json carries the fields, their changes and the BYE stop times,
 *      the user / turret identities, the direction and the turret's call id
 *   4. the console's call metadata (bt_* fields, decoded calls, history) is built from it
 *
 *   node test/metadata/bt-siprec-test.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const bt = require('../../common/bt-siprec');
const parseSiprecPayload = require('../../lib/payload-parser');
const { Srs } = require('../../recorder/lib/srs');
const { BtTurretCall } = require('../siprec-sim/bt-turret-call');
const callMeta = require('../../server/services/call-meta');

const ROOT = path.join(__dirname, '..', '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'siprec-bt-'));
const IP = '127.0.0.1';
const quiet = { info() {}, warn() {}, error() {}, debug() {}, child() { return quiet; } };
let fails = 0;
const check = (ok, label, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra !== '' ? ` — ${extra}` : ''}`); if (!ok) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const xml = (s) => new Promise((res) => require('xml2js').parseString(s, (e, o) => res(e ? null : o)));

/** A BtTurretCall that is never started: only used to produce bodies. */
function bodies(mode) {
  const src = { read: () => new Int16Array(160), label: 'x' };
  return new BtTurretCall({
    index: 7, transport: { transport: 'tcp', localPort: 5999 }, target: { host: IP, port: 5060, user: 'srs' }, localIp: IP, codec: 'pcma',
    sources: [src, src], participants: [{ aor: 'sip:1111@cucm11pub', name: 'Line 1111' }, { aor: 'sip:2222@10.12.1.230', name: '2222' }],
    durationMs: 0, scheduler: { now: () => 0, add() {}, remove() {} }, log() {}, bt: { mode, user: 'jsmith', turret: 'T-0042' },
  });
}

(async () => {
  // ------------------------------------------------------------------ 1. parsing and merging
  const c = bodies('separated');
  const s1 = bt.snapshot(await xml(c.buildMetadata('complete')));
  check(s1 && s1.vendor === 'iptrade', 'the IPTrade namespace is recognised', s1 && s1.vendor);
  check(s1.groups[0].fields.UserID === 'jsmith' && s1.groups[0].fields.TurretID === 'T-0042', 'group: UserID and TurretID captured');
  const f = s1.sessions[0].fields;
  const want = ['CallID', 'CallType', 'DeviceID', 'CTIOnly', 'Test', 'SIPCallDirection', 'Slot', 'CallRef', 'TalkState', 'Suid', 'TurretID', 'CallState'];
  check(want.every((k) => k in f), 'session: every IPTrade field captured', want.filter((k) => !(k in f)).join(', ') || 'all 12');
  check(s1.partAssoc.every((a) => a.fields.isCallingParty), 'participant-session: isCallingParty captured');
  let st = bt.merge(null, s1, { atMs: 0, method: 'INVITE' }).state;
  check(st.history.length === 0, 'the INVITE is the starting point, not a change');
  c.sessions[0].callState = 1;
  c.sessions[0].deviceId = 4;
  const m2 = bt.merge(st, bt.snapshot(await xml(c.buildMetadata('partial'))), { atMs: 3000, method: 'UPDATE' });
  st = m2.state;
  const changed = st.history[0] && st.history[0].changes.map((x) => `${x.field}:${x.from}->${x.to}`).sort().join(' ');
  check(m2.changed && changed === 'CallState:0->1 DeviceID:5->4', 'UPDATE: the changes are kept with their time and method', changed);
  c.sessions[0].stop = '2026-11-13T10:00:00.000Z';
  st = bt.merge(st, bt.snapshot(await xml(c.buildMetadata('bye'))), { atMs: 9000, method: 'BYE' }).state;
  check(st.sessions[0].stop === '2026-11-13T10:00:00.000Z' && st.sessions[0].fields.CallID === 'Turret-7-callId-01', 'BYE: the stop time is added, nothing else is cleared');
  const sum = bt.summarize(st, { mode: 'separated' });
  check(sum.bt_user_id === 'jsmith' && sum.bt_turret_id === 'T-0042' && sum.bt_call_types === 'DDI' && sum.bt_devices === 'Handset 2'
    && sum.bt_directions === 'Outgoing' && sum.bt_talk_states === 'Public' && sum.bt_call_states === 'Established' && sum.bt_slots === '111101',
  'decoded: user, turret, DDI, Handset 2, Outgoing, Public, Established, slot', JSON.stringify({ t: sum.bt_call_types, d: sum.bt_devices, s: sum.bt_call_states }));
  const ids = bt.identities(st).map((x) => `${x.kind}:${x.value}`);
  check(ids[0] === 'login:jsmith' && ids.includes('turret:T-0042'), 'identities: the login first, then the turret', ids.join(', '));
  check(bt.direction(st) === 'outbound', 'direction from SIPCallDirection 0 = outbound');

  // ------------------------------------------------------------------ 1b. group intercom (FID SIPRec API, TPO "Intercom" scenario)
  const ICX = (sessions, mode = 'complete') => ['<?xml version="1.0" encoding="UTF-8"?>', '<recording xmlns="urn:ietf:params:xml:ns:recording:1">', `<datamode>${mode}</datamode>`,
    ...sessions.map((s) => `<session session_id="${s.id}">${s.stop ? '<stop-time>2026-11-13T10:05:00Z</stop-time>' : '<start-time>2026-11-13T10:00:00Z</start-time>'}<iptrademetadata xmlns:iptrade="http://iptrade/iptradeCallRecording"><iptrade:CallID>${s.call}</iptrade:CallID><iptrade:CallType>2</iptrade:CallType></iptrademetadata></session>`),
    ...[...new Map(sessions.flatMap((s) => s.parts).map((p) => [p.id, p])).values()].map((p) => `<participant participant_id="${p.id}"><nameID aor="${p.aor}"><name xml:lang="en">${p.name}</name></nameID></participant>`),
    ...sessions.flatMap((s) => s.parts.map((p) => `<participantsessionassoc participant_id="${p.id}" session_id="${s.id}"><associate-time>2026-11-13T10:00:00Z</associate-time><iptrademetadata xmlns:iptrade="http://iptrade/iptradeCallRecording"><iptrade:isCallingParty>${p.calling}</iptrade:isCallingParty></iptrademetadata></participantsessionassoc>`)),
    '</recording>'].join('\r\n');
  const grp = { id: 'Part2', aor: 'sip:9000@10.12.1.230', name: 'Intercom 9000', calling: false };
  const u1 = { id: 'Part1', aor: 'sip:1111@iptrade-networks.com', name: '1111', calling: true };
  const u2 = { id: 'Part3', aor: 'sip:1212@iptrade-networks.com', name: '1212', calling: true };
  // 1. User1 logs on (INVITE)  2. User2 logs on (UPDATE: a second session on the same group)  5. User1 logs out (UPDATE)
  let gi = bt.merge(null, bt.snapshot(await xml(ICX([{ id: 'Sess1', call: 'TPO-callId-01', parts: [u1, grp] }]))), { atMs: 0, method: 'INVITE' }).state;
  gi = bt.merge(gi, bt.snapshot(await xml(ICX([{ id: 'Sess1', call: 'TPO-callId-01', parts: [u1, grp] }, { id: 'Sess2', call: 'TPO-callId-02', parts: [u2, grp] }], 'partial'))), { atMs: 5000, method: 'UPDATE' }).state;
  gi = bt.merge(gi, bt.snapshot(await xml(ICX([{ id: 'Sess1', call: 'TPO-callId-01', stop: true, parts: [u1, grp] }, { id: 'Sess2', call: 'TPO-callId-02', parts: [u2, grp] }], 'partial'))), { atMs: 9000, method: 'UPDATE' }).state;
  const gs = bt.summarize(gi, { mode: 'mixed' });
  const gsess = bt.btSessions(gi);
  check(gs.bt_intercom_groups === 'Intercom 9000' && gsess.every((s) => s.intercomGroup === '9000'), 'group intercom: both members\' sessions belong to "Intercom 9000" (9000)', `${gs.bt_intercom_groups}; ${gsess.map((s) => s.intercomGroup).join(',')}`);
  check(gs.bt_call_types === 'Intercom' && gs.bt_sessions === 2 && gsess[0].stop && !gsess[1].stop, 'group intercom: intercom call type, two members, the first logged out');
  // one member logged on: the group is still named
  const oneMember = bt.merge(null, bt.snapshot(await xml(ICX([{ id: 'S', call: 'c1', parts: [u1, grp] }]))), {}).state;
  check(bt.summarize(oneMember).bt_intercom_groups === 'Intercom 9000', 'group intercom with one member logged on: found by its name');
  // a group shared by two sessions is found even without a telling name
  const plain = { ...grp, name: 'Desk 9000' };
  const two = bt.merge(null, bt.snapshot(await xml(ICX([{ id: 'A', call: 'c1', parts: [u1, plain] }, { id: 'B', call: 'c2', parts: [u2, plain] }]))), {}).state;
  check(bt.summarize(two).bt_intercom_groups === 'Desk 9000', 'group intercom named otherwise: found because the members share it', bt.summarize(two).bt_intercom_groups);
  // a direct intercom (one turret to another person): no group
  const direct = bt.merge(null, bt.snapshot(await xml(ICX([{ id: 'D', call: 'c3', parts: [u1, { id: 'P9', aor: 'sip:2222@10.12.1.230', name: 'Line 2222', calling: false }] }]))), {}).state;
  check(bt.summarize(direct).bt_intercom_groups === null, 'direct intercom to one person: no intercom group');

  // ------------------------------------------------------------------ 2. one-stream SDP keeps its metadata
  const one = 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nc=IN IP4 127.0.0.1\r\nt=0 0\r\nm=audio 4000 RTP/AVP 8\r\na=label:1\r\na=sendonly\r\n';
  let parsed = null;
  try {
    parsed = await parseSiprecPayload({ req: { payload: [{ type: 'application/sdp', content: one }, { type: 'application/rs-metadata+xml', content: bodies('mixed').buildMetadata('complete') }] }, logger: quiet });
  } catch (err) { parsed = { error: err.message }; }
  check(parsed && parsed.recordingData && parsed.streams && parsed.streams.length === 1, 'payload parser: a one-stream (mixed) SDP keeps its metadata', parsed && parsed.error);

  // ------------------------------------------------------------------ 3. a logger records BT calls
  const srs = new Srs({
    cfg: { sipIp: IP, sipPort: 5287, tcp: true, udp: false, advertiseIp: IP, rtpIp: IP, rtpPortMin: 48900, rtpPortMax: 48959,
      allowedSbcAddresses: [IP], maxSessions: 20, spoolDir: path.join(TMP, 'spool'), rtpTimeoutSec: 30, maxCallSec: 0, recorderId: 1 },
    log: quiet,
  });
  await srs.start();
  const run = (mode) => new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(ROOT, 'test/siprec-sim/siprec-sim.js'), '--target', `${IP}:5287`, '--duration', '11', '--bt', mode,
      '--bt-user', 'jsmith', '--bt-turret', 'T-0042', '--local-ip', IP], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    p.on('exit', (code) => resolve({ code, out }));
  });
  const [sep, mix] = await Promise.all([run('separated'), run('mixed')]);
  check(sep.code === 0 && mix.code === 0, 'both simulated turret calls ran to their end', `${sep.code}/${mix.code}${sep.code ? `\n${sep.out.slice(-600)}` : ''}${mix.code ? `\n${mix.out.slice(-600)}` : ''}`);
  await sleep(1500);
  await srs.stop();
  const spool = path.join(TMP, 'spool');
  const sessions = fs.readdirSync(spool).map((d) => path.join(spool, d, 'session.json')).filter((x) => fs.existsSync(x)).map((x) => JSON.parse(fs.readFileSync(x, 'utf8')));
  const S = sessions.find((x) => x.siprec && x.siprec.mode === 'separated');
  const M = sessions.find((x) => x.siprec && x.siprec.mode === 'mixed');
  check(!!S && !!M, 'two recordings: one separated, one mixed', sessions.map((x) => x.siprec && x.siprec.mode).join(', '));
  if (S) {
    const e = S.siprec.ext;
    check(S.streams.length === 2 && S.streams.map((x) => x.role).sort().join() === 'local,remote', 'separated: two streams, local and remote');
    check(e.vendor === 'iptrade' && e.group.fields.UserID === 'jsmith' && e.sessions.length === 1, 'separated: IPTrade fields kept for the whole call');
    const hist = e.history.map((h) => `${h.method}:${h.changes.map((x) => x.field).join('+')}`);
    check(hist.includes('UPDATE:CallState') && hist.includes('UPDATE:DeviceID') && e.sessions[0].stop, 'separated: answered and handset swap in the history, BYE stop time kept', hist.join(' | '));
    check(S.identities[0] && S.identities[0].kind === 'login' && S.identities[0].value === 'jsmith', 'separated: the turret login is the first identity');
    check(S.direction === 'outbound' && S.callRef === 'Turret-1-callId-01', 'separated: direction and turret call id sent with the recording', `${S.direction} ${S.callRef}`);
    check(S.endReason === 'bye' && S.streams.every((x) => x.stats && x.stats.received > 400), 'separated: ended by BYE with audio on both streams', S.streams.map((x) => x.stats && x.stats.received).join('/'));
  }
  if (M) {
    const e = M.siprec.ext;
    check(M.streams.length === 1 && M.streams[0].role === 'mixed', 'mixed: one stream, recorded as mixed', M.streams.map((x) => x.role).join());
    check(e.sessions.length === 2, 'mixed: both calls on the channel are kept as sessions', `${e.sessions.length}`);
    const second = e.sessions[1] || { fields: {} };
    check(second.fields['CallRef@added'] === '2147483660' && second.stop && second.fields.CallType === '2', 'mixed: the joining call (intercom, CallRef added=…) and its stop are kept',
      JSON.stringify({ added: second.fields['CallRef@added'], stop: !!second.stop, type: second.fields.CallType }));
    check(M.identities.some((x) => x.kind === 'login' && x.value === 'jsmith-b'), 'mixed: the second call\'s login is an identity too', M.identities.map((x) => `${x.kind}:${x.value}`).join(', '));
    check(M.streams[0].stats && M.streams[0].stats.received > 400, 'mixed: audio recorded', `${M.streams[0].stats && M.streams[0].stats.received} packets`);
  }

  // ------------------------------------------------------------------ 4. the console's call metadata
  if (M) {
    const cm = callMeta.build({ r: { ...M, processing: { receivedStreams: [] } }, uuid: 'u', start: new Date(M.startTime), end: new Date(M.endTime),
      pl: { orgUnitId: 1 }, trader: null, farPerson: null, recorder: null, q: null });
    check(cm.bt_user_id === 'jsmith' && cm.bt_mode === 'mixed' && cm.bt_sessions === 2 && /Intercom/.test(cm.bt_call_types) && /DDI/.test(cm.bt_call_types),
      'call metadata: bt_* fields for search (user, mode, two calls, DDI and intercom)', `${cm.bt_call_types}`);
    check(Array.isArray(cm.bt_session_list) && cm.bt_session_list.length === 2 && cm.bt_session_list[1].call_ref_added === '2147483660', 'call metadata: each call decoded for display');
    check(Array.isArray(cm.bt_history) && cm.bt_history.length >= 3 && cm.platform_call_id === 'Turret-1-callId-01',
      'call metadata: change history and the turret call id as platform call id', `${cm.bt_history && cm.bt_history.length} changes, ${cm.platform_call_id}`);
    check(cm.direction_id === 'outbound' && /BT IPTrade, mixed/.test(cm.signaling_id), 'call metadata: direction and signalling', `${cm.direction_id}, ${cm.signaling_id}`);
  }

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(fails ? `\n${fails} failed` : '\nall passed');
  process.exit(fails ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(2); });
