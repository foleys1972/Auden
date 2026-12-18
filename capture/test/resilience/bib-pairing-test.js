#!/usr/bin/env node
'use strict';
/**
 * Cisco Built-in-Bridge: both legs of a call end up in one recording, with both sides in the stereo archive.
 *   - CUCM numbering where each leg has its own x-refci and the other's in x-farendrefci (as SIPSurge sends them),
 *     and numbering where both legs carry the same x-refci
 *   - the near leg sent through one router and the far leg through the other: both routers pick the same logger
 *   - calls still spread over both loggers
 *   - an internal call recorded at both phones stays two recordings
 *   - the stereo archive file has the near end on the left and the far end on the right
 *
 *   node test/resilience/bib-pairing-test.js
 */
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const dgram = require('dgram');
const sip = require('../../common/sip');
const { Srs } = require('../../recorder/lib/srs');
const { Router } = require('../../router/lib/router');
const { combine } = require('../../server/services/combine');
const wav = require('../../server/services/wav');
const g711 = require('../../recorder/lib/g711');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'siprec-bib-'));
const IP = '127.0.0.1';
const quiet = { info() {}, warn() {}, error() {}, debug() {}, child() { return quiet; } };
let fails = 0;
const check = (ok, label, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra !== '' ? ` — ${extra}` : ''}`); if (!ok) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const logger = (id, port, rtp) => new Srs({
  cfg: { sipIp: IP, sipPort: port, tcp: true, udp: false, advertiseIp: IP, rtpIp: IP, rtpPortMin: rtp, rtpPortMax: rtp + 199, allowedSbcAddresses: [IP],
    maxSessions: 100, spoolDir: path.join(TMP, `L${id}`), rtpTimeoutSec: 30, maxCallSec: 0, recorderId: id },
  log: quiet,
});

/** One CUCM recording leg: INVITE with SDP, then a tone, then BYE. */
async function leg(routerPort, from, hz, ms = 1000) {
  const sock = net.connect({ host: IP, port: routerPort });
  await new Promise((r) => sock.once('connect', r));
  const waiters = [];
  const framer = new sip.StreamFramer((t) => { const m = sip.parseMessage(t); if (!m.isRequest && m.status >= 200) { const w = waiters.shift(); if (w) w(m); } });
  sock.on('data', (d) => framer.push(d));
  const rtp = dgram.createSocket('udp4');
  await new Promise((r) => rtp.bind(0, IP, r));
  const callId = `${sip.rand(10)}@cucm`;
  const fromTag = sip.newTag();
  let toTag = null;
  let contact = null;
  const send = (method, cseq, body = '', uri = `sip:rec@${IP}:${routerPort};transport=tcp`) => {
    const l = [`${method} ${uri} SIP/2.0`, `Via: SIP/2.0/TCP ${IP}:${sock.localPort};branch=z9hG4bK${sip.rand(8)}`, 'Max-Forwards: 70', `From: ${from};tag=${fromTag}`,
      `To: <sip:rec@${IP}>${toTag ? `;tag=${toTag}` : ''}`, `Call-ID: ${callId}`, `CSeq: ${cseq} ${method}`, `Contact: <sip:cucm@${IP}:${sock.localPort};transport=tcp>`,
      ...(body ? ['Content-Type: application/sdp'] : []), `Content-Length: ${Buffer.byteLength(body)}`];
    sock.write(`${l.join('\r\n')}\r\n\r\n${body}`);
  };
  const sdp = ['v=0', `o=cucm 1 1 IN IP4 ${IP}`, 's=-', `c=IN IP4 ${IP}`, 't=0 0', `m=audio ${rtp.address().port} RTP/AVP 0`, 'a=rtpmap:0 PCMU/8000', 'a=sendonly', ''].join('\r\n');
  const ans = new Promise((r) => waiters.push(r));
  send('INVITE', 1, sdp);
  const r = await Promise.race([ans, sleep(5000).then(() => null)]);
  if (!r || r.status !== 200) { sock.destroy(); rtp.close(); return { status: r ? r.status : 0 }; }
  toTag = sip.tagOf(sip.header(r, 'to'));
  contact = sip.uriOf(sip.header(r, 'contact'));
  const port = Number(/m=audio (\d+)/.exec(r.body)[1]);
  send('ACK', 1, '', contact);
  for (let i = 0; i < ms / 20; i++) {
    const pcm = new Int16Array(160);
    for (let k = 0; k < 160; k++) pcm[k] = Math.round(8000 * Math.sin((2 * Math.PI * hz * (i * 160 + k)) / 8000));
    const h = Buffer.alloc(12);
    h[0] = 0x80; h[1] = 0; h.writeUInt16BE(i, 2); h.writeUInt32BE(i * 160, 4); h.writeUInt32BE(hz, 8);
    rtp.send(Buffer.concat([h, g711.encode(pcm, 'pcmu')]), port, IP);
    await sleep(20);
  }
  const bye = new Promise((res) => waiters.push(res));
  send('BYE', 2, '', contact);
  await Promise.race([bye, sleep(3000)]);
  sock.destroy(); rtp.close();
  return { status: 200, contact };
}

const fromOf = (leg, refci, farRefci, nearAddr, farAddr) => `<sip:${nearAddr}@cucm;x-${leg}end;x-refci=${refci};x-nearendclusterid=NYCUCM;x-nearenddevice=SEP${nearAddr}0000;`
  + `x-nearendaddr=${nearAddr};x-farendrefci=${farRefci};x-farendclusterid=NYCUCM;x-farenddevice=SEP${farAddr}0000;x-farendaddr=${farAddr}>`;
const sessions = (srs) => (fs.existsSync(srs.cfg.spoolDir) ? fs.readdirSync(srs.cfg.spoolDir) : []).map((d) => path.join(srs.cfg.spoolDir, d))
  .filter((d) => fs.existsSync(path.join(d, 'session.json'))).map((d) => ({ dir: d, s: JSON.parse(fs.readFileSync(path.join(d, 'session.json'), 'utf8')) }));

(async () => {
  if (typeof g711.encode !== 'function') throw new Error('g711.encode missing');
  const L1 = logger(21, 5410, 47000);
  const L2 = logger(22, 5420, 47400);
  await L1.start(); await L2.start();
  const view = () => ({
    generatedAt: new Date().toISOString(),
    groups: [{ id: 1, name: 'g', redundancy: 'n_plus_1',
      loggers: [[21, L1], [22, L2]].map(([id, s]) => ({ id, name: `L${id}`, address: `${IP}:${s.cfg.sipPort}`, activeCalls: s.load(), maxSessions: 100, statusAgeMs: 0 })),
      members: [[21, L1], [22, L2]].map(([id, s]) => ({ id, name: `L${id}`, address: `${IP}:${s.cfg.sipPort}`, mode: 'active' })) }],
    sources: [{ match: IP, integrationId: 1, groupId: 1 }],
  });
  const client = { placement: async () => view(), liveCalls: async () => ({ calls: [] }) };
  const RA = new Router({ cfg: { sipIp: IP, sipPort: 5430, advertiseIp: IP, cacheFile: path.join(TMP, 'a.json') }, client, log: quiet });
  const RB = new Router({ cfg: { sipIp: IP, sipPort: 5431, advertiseIp: IP, cacheFile: path.join(TMP, 'b.json') }, client, log: quiet });
  await RA.start(); await RB.start();

  // 12 calls, crossed references (SIPSurge / own-refci numbering), near leg via router A, far leg via router B
  let refci = 15666100;
  const calls = [];
  for (let i = 0; i < 12; i++) {
    const near = ++refci; const far = ++refci;
    const a = 2000 + i; const b = 3000 + i;
    calls.push(Promise.all([leg(5430, fromOf('near', near, far, a, b), 440), sleep(30).then(() => leg(5431, fromOf('far', far, near, a, b), 1000))]));
  }
  // same-refci numbering (both legs carry the recorded phone's x-refci), through one router
  calls.push(Promise.all([leg(5430, fromOf('near', 777, 888, 4001, 4002), 440), leg(5430, fromOf('far', 777, 888, 4001, 4002), 1000)]));
  // an internal call recorded at both phones: phone 5001's legs (refci 901, far 902) and phone 5002's legs (902, 901)
  calls.push(Promise.all([leg(5430, fromOf('near', 901, 902, 5001, 5002), 440), leg(5431, fromOf('far', 901, 902, 5001, 5002), 1000),
    leg(5431, fromOf('near', 902, 901, 5002, 5001), 440), leg(5430, fromOf('far', 902, 901, 5002, 5001), 1000)]));
  const res = await Promise.all(calls);
  check(res.flat().every((x) => x.status === 200), 'every leg answered', res.flat().map((x) => x.status).join(' '));
  await sleep(1500); // Cisco sessions close shortly after their last leg

  const all = [...sessions(L1), ...sessions(L2)];
  const labels = all.map((x) => x.s.streams.map((st) => st.label).sort().join(','));
  const paired = labels.filter((l) => l === '1,2').length;
  check(all.length === 15 && paired === 15, 'each call is one recording holding both legs (near end and far end)', `${all.length} recordings, ${paired} with both legs: ${labels.join(' ')}`);
  check(sessions(L1).length > 0 && sessions(L2).length > 0, 'calls are spread over both loggers', `L1 ${sessions(L1).length}, L2 ${sessions(L2).length}`);
  const sid = all.find((x) => x.s.cisco && x.s.cisco.legs && x.s.cisco.legs.near && /x-refci=15666101;/.test(x.s.cisco.legs.near.from));
  check(sid && sid.s.sipCallId === 'NYCUCM:15666101' && sid.s.cisco.refci === '15666101', 'the recording carries the recorded phone\'s (near-end) call reference', sid ? sid.s.sipCallId : 'not found');
  const internal = all.filter((x) => x.s.cisco && ['5001', '5002'].includes(x.s.cisco.nearAddr));
  check(internal.length === 2 && internal.every((x) => x.s.streams.length === 2), 'an internal call recorded at both phones stays two recordings');

  // stereo: near end left, far end right
  const one = all[0];
  const out = combine(one.s.streams.map((st) => ({ path: path.join(one.dir, st.file), role: st.role, label: st.label })), 'stereo', path.join(TMP, 'call.wav'));
  const info = wav.info(out.path);
  const data = fs.readFileSync(out.path).subarray(info.dataOffset);
  let l = 0; let r = 0;
  for (let i = 0; i + 3 < data.length; i += 4) { l += Math.abs(data.readInt16LE(i)); r += Math.abs(data.readInt16LE(i + 2)); }
  check(info.channels === 2 && l > 0 && r > 0 && out.left.join() === '1' && out.right.join() === '2', 'stereo archive: near end on the left, far end on the right, both with audio',
    `left ${Math.round(l / (data.length / 4))} right ${Math.round(r / (data.length / 4))} average level`);

  RA.stop(); RB.stop();
  await L1.stop(); await L2.stop();
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(fails ? `\n${fails} failed` : '\nall passed');
  process.exit(fails ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(2); });
