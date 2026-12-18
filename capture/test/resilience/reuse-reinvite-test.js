#!/usr/bin/env node
'use strict';
/**
 * Calls closed by the logger, changes during a call, and recovery of long calls:
 *   - the sender the SDP names (address and port) is preferred: audio from another port of that address is recorded
 *     only until the named sender starts (an earlier call still sending to a reused port)
 *   - a port whose call was closed without the source ending it rests, and is used again only when no other is left
 *   - a call the logger closes itself (no audio) sends the source a BYE
 *   - a re-INVITE that adds a media line gets a stream, a port and an answer line for it
 *   - metadata sent during the call is kept, and the people it names reach the recording's identities
 *   - after a restart, every hour-file of a stream keeps that stream's side
 *
 *   node test/resilience/reuse-reinvite-test.js
 */
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const sip = require('../../common/sip');
const { StreamWriter, wavHeader } = require('../../recorder/lib/stream-writer');
const { Srs, PortPool } = require('../../recorder/lib/srs');
const { Router } = require('../../router/lib/router');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'siprec-reuse-'));
const IP = '127.0.0.1';
const quiet = { info() {}, warn() {}, error() {}, debug() {}, child() { return quiet; } };
let fails = 0;
const check = (ok, label, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra !== '' ? ` — ${extra}` : ''}`); if (!ok) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const frame = Buffer.alloc(160, 0x00);
const rinfo = (address, port) => ({ address, port });

function rtp(pt, seq, ts, payload, ssrc) {
  const b = Buffer.alloc(12 + payload.length);
  b[0] = 0x80; b[1] = pt;
  b.writeUInt16BE(seq & 0xffff, 2); b.writeUInt32BE(ts >>> 0, 4); b.writeUInt32BE(ssrc, 8);
  payload.copy(b, 12);
  return b;
}

function latch() {
  const w = new StreamWriter({ file: path.join(TMP, 'latch.wav'), sessionStart: Date.now() + 60000, expectFrom: '10.1.1.1', expectPort: 40000 });
  w.onPacket(rtp(0, 1, 0, frame, 0xaaaa), rinfo('10.1.1.1', 39000));
  check(w.source === '10.1.1.1:39000' && w.stats.received === 1, 'audio from another port of the SDP address is recorded while it is all there is');
  w.onPacket(rtp(0, 500, 8000, frame, 0xbbbb), rinfo('10.1.1.1', 40000));
  check(w.source === '10.1.1.1:40000' && w.stats.relatched === 1 && w.stats.received === 2, 'the sender the SDP names takes the stream over when it starts');
  w.onPacket(rtp(0, 2, 160, frame, 0xaaaa), rinfo('10.1.1.1', 39000));
  check(w.stats.received === 2 && w.stats.foreign === 1, 'the other sender is then dropped as foreign');
  w.onPacket(rtp(0, 3, 320, frame, 0xcccc), rinfo('10.1.1.1', 41000));
  check(w.source === '10.1.1.1:40000' && w.stats.foreign === 2, 'the named sender is not displaced by another port');
  w.expect('10.1.1.1', 42000); // a re-INVITE moves the media port on the same address
  w.onPacket(rtp(0, 501, 8160, frame, 0xbbbb), rinfo('10.1.1.1', 42000));
  check(w.source === '10.1.1.1:42000' && w.stats.received === 3, 'a new media port in a re-INVITE is followed');
  w.close();

  const plain = new StreamWriter({ file: path.join(TMP, 'plain.wav'), sessionStart: Date.now() + 60000, expectFrom: '10.1.1.1' });
  plain.onPacket(rtp(0, 1, 0, frame, 0xaaaa), rinfo('10.1.1.1', 39000));
  plain.onPacket(rtp(0, 2, 160, frame, 0xbbbb), rinfo('10.1.1.1', 40000));
  check(plain.source === '10.1.1.1:39000' && plain.stats.foreign === 1, 'with no SDP port known the first sender keeps the stream, as before');
  plain.close();
}

async function pool() {
  const p = new PortPool(49200, 49203); // two ports: 49200 and 49202
  const a = await p.take(IP);
  a.sock.close();
  p.give(a.port, 60000);
  check(p.available() === 2 && p.free.length === 1, 'a resting port still counts as available');
  const b = await p.take(IP);
  check(b.port !== a.port, 'a resting port is not handed out while another is free', `${b.port}`);
  const c = await p.take(IP);
  check(c.port === a.port, 'a resting port is used when no other port is left', `${c.port}`);
  b.sock.close(); c.sock.close();
  p.give(b.port, 20);
  p.give(c.port);
  await sleep(40);
  p.settle();
  check(p.free.length === 2 && !p.resting.length, 'a port is free again when its rest is over');
}

const META = (people) => `<?xml version="1.0"?><recording xmlns="urn:ietf:params:xml:ns:recording:1"><datamode>complete</datamode><session session_id="s1"/>${
  people.map((p, i) => `<participant participant_id="p${i}"><nameID aor="${p.aor}"/></participant>`).join('')}${
  people.map((p) => `<stream stream_id="st${p.label}" session_id="s1"><label>${p.label}</label></stream>`).join('')}${
  people.map((p, i) => `<participantstreamassoc participant_id="p${i}"><send>st${p.label}</send></participantstreamassoc>`).join('')}</recording>`;
const SDP = (labels) => ['v=0', `o=src 1 1 IN IP4 ${IP}`, 's=-', `c=IN IP4 ${IP}`, 't=0 0',
  ...labels.flatMap((l, i) => [`m=audio ${40000 + i * 2} RTP/AVP 0`, 'a=rtpmap:0 PCMU/8000', `a=label:${l}`, 'a=sendonly']), ''].join('\r\n');

async function dialog() {
  const port = 5212;
  const spoolDir = path.join(TMP, 'spool');
  const L = new Srs({
    cfg: {
      sipIp: IP, sipPort: port, tcp: true, udp: false, advertiseIp: IP, rtpIp: IP,
      rtpPortMin: 49300, rtpPortMax: 49319, allowedSbcAddresses: [IP], maxSessions: 4,
      spoolDir, rtpTimeoutSec: 0, maxCallSec: 0, recorderId: 502,
    },
    log: quiet,
  });
  await L.start();
  const fromTag = sip.newTag();
  const callId = `${sip.rand(10)}@reuse-reinvite`;
  const sock = net.connect({ host: IP, port });
  await new Promise((r, j) => { sock.once('connect', r); sock.once('error', j); });
  const replies = [];
  const requests = [];
  const framer = new sip.StreamFramer((t) => { const m = sip.parseMessage(t); if (m.isRequest) requests.push(m); else if (m.status >= 200) replies.push(m); });
  sock.on('data', (d) => framer.push(d));
  let cseq = 0;
  const send = (method, { toTag, people, labels } = {}) => {
    const body = labels
      ? ['--b1', 'Content-Type: application/sdp', '', SDP(labels), '--b1', 'Content-Type: application/rs-metadata+xml', 'Content-Disposition: recording-session', '', META(people), '--b1--', ''].join('\r\n')
      : '';
    if (method !== 'ACK') cseq++;
    const lines = [
      `${method} sip:srs@${IP}:${port};transport=tcp SIP/2.0`, `Via: SIP/2.0/TCP ${IP};branch=z9hG4bK${sip.rand(8)}`, 'Max-Forwards: 70',
      `From: <sip:src@${IP}>;tag=${fromTag}`, `To: <sip:srs@${IP}>${toTag ? `;tag=${toTag}` : ''}`, `Call-ID: ${callId}`, `CSeq: ${cseq} ${method}`,
      `Contact: <sip:src@${IP};transport=tcp>`, ...(labels ? ['Content-Type: multipart/mixed;boundary=b1'] : []), `Content-Length: ${Buffer.byteLength(body)}`,
    ];
    sock.write(`${lines.join('\r\n')}\r\n\r\n${body}`);
  };
  const wait = async (n) => {
    for (let i = 0; i < 100 && replies.length < n; i++) await sleep(20);
    return replies[n - 1];
  };
  const alice = { aor: 'sip:1001@bank', label: 1 };
  const client = { aor: 'sip:+442070000001@pstn', label: 2 };
  const carol = { aor: 'sip:1002@bank', label: 3 };
  const other = { aor: 'sip:+442070000009@pstn', label: 2 };

  send('INVITE', { people: [alice, client], labels: [1, 2] });
  const inv = await wait(1);
  const toTag = inv && sip.tagOf(sip.header(inv, 'to'));
  check(inv && inv.status === 200 && L.sessions.size === 1, 'the call is accepted with two streams');
  send('ACK', { toTag });
  const s = L.sessions.get(callId);

  L.cfg.allowedSbcAddresses = [];
  const st = s.streams[0];
  const received = st.writer.stats.received;
  L.rx(st)(rtp(0, 1, 0, frame, 0xaaaa), rinfo(IP, 40000));
  check(st.writer.stats.received === received + 1, 'an existing call keeps receiving RTP after its source is removed');
  const foreign = st.writer.stats.foreign;
  L.rx(st)(rtp(0, 2, 160, frame, 0xbbbb), rinfo('127.0.0.2', 40000));
  check(st.writer.stats.foreign === foreign + 1, 'an address not authorized for the call remains blocked');
  let newCallReply = '';
  L.onText([
    `INVITE sip:srs@${IP} SIP/2.0`, `Via: SIP/2.0/TCP ${IP};branch=z9hG4bKnew`,
    `From: <sip:src@${IP}>;tag=new`, `To: <sip:srs@${IP}>`, 'Call-ID: removed-source-new-call',
    'CSeq: 1 INVITE', 'Content-Length: 0', '', '',
  ].join('\r\n'), { remote: IP, transport: 'tcp', send: (text) => { newCallReply = text; } });
  check(/^SIP\/2.0 403/.test(newCallReply), 'a removed source cannot start another call');
  let foreignByeReply = '';
  L.onText([
    `BYE sip:srs@${IP} SIP/2.0`, `Via: SIP/2.0/TCP 127.0.0.2;branch=z9hG4bKforeign`,
    `From: <sip:src@${IP}>;tag=${fromTag}`, `To: <sip:srs@${IP}>;tag=${toTag}`, `Call-ID: ${callId}`,
    'CSeq: 2 BYE', 'Content-Length: 0', '', '',
  ].join('\r\n'), { remote: '127.0.0.2', transport: 'tcp', send: (text) => { foreignByeReply = text; } });
  check(/^SIP\/2.0 403/.test(foreignByeReply) && L.sessions.has(callId), 'an unauthorized address cannot end the existing call');

  // a third party's stream is added, and the remote side is now someone else (a transfer)
  send('INVITE', { toTag, people: [alice, other, carol], labels: [1, 2, 3] });
  const re = await wait(2);
  const mlines = re ? re.body.split('\r\n').filter((l) => l.startsWith('m=')) : [];
  check(re && re.status === 200 && mlines.length === 3 && mlines.every((l) => !/^m=audio 0 /.test(l)), 'a re-INVITE adding a media line is answered with a port for it', mlines.join(' | '));
  send('ACK', { toTag });
  check(s.streams.filter((x) => !x.rejected && x.writer).length === 3, 'the added stream is being recorded');
  L.rx(s.streams[2])(rtp(0, 1, 0, frame, 0xcccc), rinfo(IP, 40004));
  check(s.streams[2].writer.stats.received === 1, 'a stream added after source removal receives authorized RTP');
  await sleep(150);
  const meta = JSON.parse(fs.readFileSync(path.join(s.dir, 'meta.json'), 'utf8'));
  check((meta.siprec.updates || []).length === 1 && meta.siprec.callee && Object.keys(meta.streamFiles || {}).length === 3,
    'the new metadata is kept beside what the call started with');
  check(s.streams[2].aor === carol.aor, 'the added stream is given the party the metadata names');

  send('INVITE', { toTag, people: [alice, other, carol], labels: [1, 2, 3] });
  await wait(3);
  send('ACK', { toTag });
  await sleep(100);
  check(s.meta.siprec.updates.length === 1, 'the same metadata sent again (a refresh) is not counted as a change');
  L.cfg.allowedSbcAddresses = [IP];

  // no audio: the logger closes the call and tells the source
  L.cfg.rtpTimeoutSec = 1;
  await sleep(1200);
  L.watchdog();
  for (let i = 0; i < 50 && !requests.length; i++) await sleep(20);
  const bye = requests[0];
  check(bye && bye.method === 'BYE' && sip.header(bye, 'call-id') === callId && sip.tagOf(sip.header(bye, 'from')) === toTag && sip.tagOf(sip.header(bye, 'to')) === fromTag,
    'a call closed for no audio sends the source a BYE in the call\'s dialog');
  check(L.sessions.size === 0 && L.ports.resting.length === 3 && L.ports.available() === 10, 'its ports rest instead of going straight to the next call', `${L.ports.resting.length} resting`);

  const done = path.join(s.dir, 'session.json');
  for (let i = 0; i < 100 && !fs.existsSync(done); i++) await sleep(20);
  const session = fs.existsSync(done) ? JSON.parse(fs.readFileSync(done, 'utf8')) : { streams: [], identities: [] };
  const ids = session.identities.map((x) => `${x.kind}:${x.value}`);
  check(session.streams.length === 3 && session.streams.map((x) => x.role).join() === 'local,remote,remote', 'the recording lists all three streams');
  check(['extension:1001', 'phone:+442070000001', 'extension:1002', 'phone:+442070000009'].every((x) => ids.includes(x)) && ids[0] === 'sipUri:sip:1001@bank',
    'everyone named during the call is in the recording\'s identities, the local side first', ids.filter((x) => !x.startsWith('sipUri')).join(' '));

  // a call ended by its source frees its ports at once
  const callId2 = `${sip.rand(10)}@reuse-reinvite`;
  const before = L.ports.resting.length;
  const text = (method, n, to, body) => [
    `${method} sip:srs@${IP}:${port};transport=tcp SIP/2.0`, `Via: SIP/2.0/TCP ${IP};branch=z9hG4bK${sip.rand(8)}`, 'Max-Forwards: 70',
    `From: <sip:src@${IP}>;tag=second`, `To: <sip:srs@${IP}>${to ? `;tag=${to}` : ''}`, `Call-ID: ${callId2}`, `CSeq: ${n} ${method}`,
    `Contact: <sip:src@${IP};transport=tcp>`, ...(body ? ['Content-Type: multipart/mixed;boundary=b1'] : []), `Content-Length: ${Buffer.byteLength(body || '')}`, '', body || '',
  ].join('\r\n');
  const n0 = replies.length;
  sock.write(text('INVITE', 1, null, ['--b1', 'Content-Type: application/sdp', '', SDP([1, 2]), '--b1', 'Content-Type: application/rs-metadata+xml', '', META([alice, client]), '--b1--', ''].join('\r\n')));
  const inv2 = await wait(n0 + 1);
  const toTag2 = inv2 && sip.tagOf(sip.header(inv2, 'to'));
  L.cfg.allowedSbcAddresses = [];
  sock.write(text('ACK', 1, toTag2));
  sock.write(text('BYE', 2, toTag2));
  await wait(n0 + 2);
  check(inv2 && inv2.status === 200 && L.ports.resting.length === before && L.sessions.size === 0, 'a removed source can end its existing call and free its ports');
  L.cfg.allowedSbcAddresses = [IP];

  const ciscoText = (method, leg, tag) => [
    `${method} sip:srs@${IP}:${port};transport=tcp SIP/2.0`, `Via: SIP/2.0/TCP ${IP};branch=z9hG4bK${sip.rand(8)}`,
    `From: <sip:1001@cucm;x-${leg}end;x-refci=777001;x-farendrefci=777002;x-nearendclusterid=lab;x-nearenddevice=SEP001>;tag=${leg}`,
    `To: <sip:srs@${IP}>${tag ? `;tag=${tag}` : ''}`, `Call-ID: cisco-${leg}-removal`, `CSeq: ${method === 'BYE' ? 2 : 1} ${method}`,
    `Contact: <sip:src@${IP};transport=tcp>`, 'Content-Length: 0', '', '',
  ].join('\r\n');
  let ciscoSource = true;
  const R = new Router({
    cfg: { sipIp: IP, sipPort: 5213, advertiseIp: IP, cacheFile: path.join(TMP, 'router-placement.json') },
    client: { placement: async () => ({
      groups: [{ id: 1, name: 'Cisco', loggers: [{ id: 502, name: 'logger', address: `${IP}:${port}`, online: true, activeCalls: 0, maxSessions: 4 }],
        members: [{ id: 502, name: 'logger', address: `${IP}:${port}`, mode: 'active', online: true }] }],
      sources: ciscoSource ? [{ match: IP, groupId: 1, integrationId: 1, sourceAdmission: 1 }] : [],
    }) }, log: quiet,
  });
  let ciscoSock;
  try {
    await R.start();
    ciscoSock = net.connect({ host: IP, port: 5213 });
    await new Promise((resolve, reject) => { ciscoSock.once('connect', resolve); ciscoSock.once('error', reject); });
    const ciscoFramer = new sip.StreamFramer((t) => {
      const m = sip.parseMessage(t);
      if (!m.isRequest && m.status >= 200) replies.push(m);
    });
    ciscoSock.on('data', (data) => ciscoFramer.push(data));
    L.cfg.sourceAdmissionEnforced = true;
    L.cfg.sourceAdmissionRouters = [IP];
    let legacyRouterReply = '';
    const forwardedWithoutProof = ciscoText('INVITE', 'near').replace('From:', `Via: SIP/2.0/TCP ${IP};branch=z9hG4bKsource\r\nFrom:`);
    L.onText(forwardedWithoutProof, { remote: IP, transport: 'tcp', send: (text) => { legacyRouterReply = text; } });
    check(/^SIP\/2.0 503/.test(legacyRouterReply), 'an upgraded logger rejects a legacy router without source proof');
    let wrongSourceReply = '';
    const wrongSource = forwardedWithoutProof.replace('Content-Length:', `X-Rec-Admission: ${'a'.repeat(32)};ip=127.0.0.2\r\nContent-Length:`);
    L.onText(wrongSource, { remote: IP, transport: 'tcp', send: (text) => { wrongSourceReply = text; } });
    check(/^SIP\/2.0 503/.test(wrongSourceReply), 'the logger rejects a router-provided source that is not allowed');
    const ciscoStart = replies.length;
    ciscoSock.write(ciscoText('INVITE', 'near'));
    const near = await wait(ciscoStart + 1);
    const nearTag = near && sip.tagOf(sip.header(near, 'to'));
    ciscoSock.write(ciscoText('ACK', 'near', nearTag));
    L.cfg.allowedSbcAddresses = [];
    ciscoSource = false;
    await R.refreshView();
    let foreignCiscoReply = '';
    L.onText(ciscoText('INVITE', 'far'), { remote: '127.0.0.2', transport: 'tcp', send: (text) => { foreignCiscoReply = text; } });
    check(/^SIP\/2.0 403/.test(foreignCiscoReply), 'an unauthorized address cannot join the existing Cisco call');
    ciscoSock.write(ciscoText('INVITE', 'far'));
    const far = await wait(ciscoStart + 2);
    const farTag = far && sip.tagOf(sip.header(far, 'to'));
    check(near && near.status === 200 && far && far.status === 200 && L.activeCalls() === 1,
      'the second Cisco leg can join its existing call after source removal');
    ciscoSock.write(ciscoText('ACK', 'far', farTag));
    const farLeg = L.sessions.get('cisco-far-removal');
    if (farLeg) L.rx(farLeg.streams[0])(rtp(0, 1, 0, frame, 0xdddd), rinfo(IP, 40000));
    check(farLeg && farLeg.streams[0].writer.stats.received === 1, 'the second Cisco leg retains its call authorization for RTP');
    ciscoSock.write(ciscoText('BYE', 'near', nearTag));
    ciscoSock.write(ciscoText('BYE', 'far', farTag));
    await wait(ciscoStart + 4);
  } finally {
    if (ciscoSock) ciscoSock.destroy();
    R.stop();
    L.cfg.allowedSbcAddresses = [IP];
    L.cfg.sourceAdmissionEnforced = false;
  }

  // recovery after a restart: a long call's hour-files, and a call whose labels do not sort in SDP order
  const wav = (dir, name) => fs.writeFileSync(path.join(dir, name), Buffer.concat([wavHeader(3200), Buffer.alloc(3200)]));
  const old = path.join(spoolDir, 'recover-old');
  fs.mkdirSync(old);
  fs.writeFileSync(path.join(old, 'meta.json'), JSON.stringify({ sessionKey: 'recover-old', startTime: new Date().toISOString(), siprec: { streams: [] } }));
  for (const f of ['stream-1.wav', 'stream-1.002.wav', 'stream-2.wav', 'stream-2.002.wav']) wav(old, f);
  await L.recoverFolder('recover-old', old);
  const r1 = JSON.parse(fs.readFileSync(path.join(old, 'session.json'), 'utf8')).streams.map((x) => `${x.file}=${x.role}`).join(' ');
  check(r1 === 'stream-1.wav=local stream-1.002.wav=local stream-2.wav=remote stream-2.002.wav=remote', 'every hour-file of a recovered stream keeps its side', r1);

  const listed = path.join(spoolDir, 'recover-listed');
  fs.mkdirSync(listed);
  fs.writeFileSync(path.join(listed, 'meta.json'), JSON.stringify({
    sessionKey: 'recover-listed', startTime: new Date().toISOString(), siprec: { streams: [{ label: '9', aor: 'sip:1001@bank' }] },
    streamFiles: { 'stream-9.wav': { label: '9', role: 'local' }, 'stream-10.wav': { label: '10', role: 'remote' } },
  }));
  for (const f of ['stream-9.wav', 'stream-10.wav']) wav(listed, f);
  await L.recoverFolder('recover-listed', listed);
  const r2 = JSON.parse(fs.readFileSync(path.join(listed, 'session.json'), 'utf8')).streams;
  check(r2.find((x) => x.file === 'stream-9.wav').role === 'local' && r2.find((x) => x.file === 'stream-10.wav').role === 'remote'
    && r2.find((x) => x.file === 'stream-9.wav').aor === 'sip:1001@bank', 'a recovered call takes each stream\'s side from the call\'s own list');

  sock.destroy();
  await L.stop();
}

(async () => {
  try {
    latch();
    await pool();
    await dialog();
  } catch (err) {
    console.log(`FAIL  unexpected error — ${err.stack}`);
    fails++;
  } finally {
    await sleep(200);
    fs.rmSync(TMP, { recursive: true, force: true });
  }
  console.log(fails ? `\n${fails} check(s) failed` : '\nall checks passed');
  process.exit(fails ? 1 : 0);
})();
