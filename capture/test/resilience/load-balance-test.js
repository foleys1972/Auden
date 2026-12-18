#!/usr/bin/env node
'use strict';
/**
 * Routers balance on the loggers' real load, not on late heartbeats (what went wrong in the 09 Nov load test,
 * when calls were refused while both loggers were half empty):
 *   - the console's view says both loggers are full (a heartbeat from 30 s ago); the loggers are actually empty:
 *     calls are placed anyway, from the count the loggers give on the router's keepalives (X-Rec-Load)
 *   - the calls are spread evenly over the two loggers
 *   - the console's view says a logger has room it does not have (its own limit is lower): the router stops
 *     sending to it at the logger's own limit instead of collecting 503s
 *   - the console is too busy to take heartbeats (09 Nov 10:29): its view says both loggers are offline, but they
 *     answer the router, so calls are still placed; a logger offline in the view that does not answer gets none
 *
 *   node test/resilience/load-balance-test.js
 */
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const sip = require('../../common/sip');
const { Srs } = require('../../recorder/lib/srs');
const { Router } = require('../../router/lib/router');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'siprec-lb-'));
const IP = '127.0.0.1';
const quiet = { info() {}, warn() {}, error() {}, debug() {}, child() { return quiet; } };
let fails = 0;
const check = (ok, label, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra !== '' ? ` — ${extra}` : ''}`); if (!ok) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const logger = (id, port, rtp, maxSessions) => new Srs({
  cfg: { sipIp: IP, sipPort: port, tcp: true, udp: false, advertiseIp: IP, rtpIp: IP, rtpPortMin: rtp, rtpPortMax: rtp + 399, allowedSbcAddresses: [IP],
    maxSessions, spoolDir: path.join(TMP, `L${id}`), rtpTimeoutSec: 0, maxCallSec: 0, recorderId: id },
  log: quiet,
});

const socks = [];
async function call(routerPort) {
  const sock = net.connect({ host: IP, port: routerPort });
  await new Promise((r) => sock.once('connect', r));
  socks.push(sock);
  const waiters = [];
  const framer = new sip.StreamFramer((t) => { const m = sip.parseMessage(t); if (!m.isRequest && m.status >= 200) { const w = waiters.shift(); if (w) w(m); } });
  sock.on('data', (d) => framer.push(d));
  const sdp = ['v=0', `o=sbc 1 1 IN IP4 ${IP}`, 's=-', `c=IN IP4 ${IP}`, 't=0 0', 'm=audio 40000 RTP/AVP 0', 'a=label:1', 'a=sendonly', 'm=audio 40002 RTP/AVP 0', 'a=label:2', 'a=sendonly', ''].join('\r\n');
  const meta = '<?xml version="1.0" encoding="UTF-8"?><recording xmlns="urn:ietf:params:xml:ns:recording:1"><datamode>complete</datamode></recording>';
  const body = ['--b1', 'Content-Type: application/sdp', '', sdp, '--b1', 'Content-Type: application/rs-metadata+xml', 'Content-Disposition: recording-session', '', meta, '--b1--', ''].join('\r\n');
  const head = [`INVITE sip:srs@${IP}:${routerPort};transport=tcp SIP/2.0`, `Via: SIP/2.0/TCP ${IP}:${sock.localPort};branch=z9hG4bK${sip.rand(8)}`, 'Max-Forwards: 70',
    `From: <sip:sbc@${IP}>;tag=${sip.newTag()}`, `To: <sip:srs@${IP}>`, `Call-ID: ${sip.rand(10)}@lb-test`, 'CSeq: 1 INVITE', `Contact: <sip:sbc@${IP}:${sock.localPort};transport=tcp>`,
    'Content-Type: multipart/mixed;boundary=b1', `Content-Length: ${Buffer.byteLength(body)}`];
  const r = new Promise((res) => waiters.push(res));
  sock.write(`${head.join('\r\n')}\r\n\r\n${body}`);
  return Promise.race([r, sleep(8000).then(() => ({ status: 0 }))]);
}

(async () => {
  const A = logger(81, 5710, 46000, 100);
  const B = logger(82, 5720, 46400, 100);
  await A.start(); await B.start();
  let view = { A: { calls: 150, max: 150 }, B: { calls: 150, max: 150 } };
  const client = {
    placement: async () => ({
      generatedAt: new Date().toISOString(),
      groups: [{ id: 1, name: 'g', redundancy: 'n_plus_1',
        // a heartbeat from 30 s ago: both full
        loggers: [['A', 81, A], ['B', 82, B]].map(([k, id, s]) => ({ id, name: `L${id}`, address: `${IP}:${s.cfg.sipPort}`, activeCalls: view[k].calls, maxSessions: view[k].max, statusAgeMs: 30000, online: view[k].online !== false }))
          // C: nothing listens there
          .concat(view.C ? [{ id: 83, name: 'L83', address: `${IP}:5799`, activeCalls: 0, maxSessions: 150, statusAgeMs: 60000, online: false }] : []),
        members: [[81, A], [82, B]].map(([id, s]) => ({ id, name: `L${id}`, address: `${IP}:${s.cfg.sipPort}`, mode: 'active' })) }],
      sources: [{ match: IP, integrationId: 1, groupId: 1 }],
    }),
    liveCalls: async () => ({ callIds: [] }),
  };
  const R = new Router({ cfg: { sipIp: IP, sipPort: 5730, advertiseIp: IP, cacheFile: path.join(TMP, 'r.json') }, client, log: quiet });
  await R.start();
  await sleep(2600); // one round of keepalives

  const res = [];
  for (let i = 0; i < 40; i++) res.push(await call(5730));
  const ok = res.filter((r) => r.status === 200).length;
  check(ok === 40, 'the console\'s late view says both loggers are full; they are empty — every call is placed', `${ok} of 40 answered`);
  const a = A.activeCalls();
  const b = B.activeCalls();
  check(Math.abs(a - b) <= 2, 'the calls are spread evenly over both loggers', `A ${a}, B ${b}`);

  // logger B's own limit is lower than the console thinks: the router stops at it
  B.cfg.maxSessions = b; // B is full by its own limit, though the console says it has room
  view = { A: { calls: 0, max: 150 }, B: { calls: 0, max: 150 } };
  await R.refreshView();
  await sleep(2600);
  const before503 = R.stats.overflow || 0;
  const more = [];
  for (let i = 0; i < 20; i++) more.push(await call(5730));
  const placedB = B.activeCalls() - b;
  check(more.every((r) => r.status === 200) && placedB === 0 && (R.stats.overflow || 0) - before503 <= 1,
    'a logger\'s own lower limit is respected: it gets no more calls than it can take (no run of 503s)', `B took ${placedB}, 503s ${(R.stats.overflow || 0) - before503}, A now ${A.activeCalls()}`);

  // the console cannot take heartbeats: its view has both loggers offline (and a dead one, C, offline too)
  B.cfg.maxSessions = 100;
  view = { A: { calls: 0, max: 150, online: false }, B: { calls: 0, max: 150, online: false }, C: true };
  await R.refreshView();
  await sleep(2600);
  const a0 = A.activeCalls(); const b0 = B.activeCalls();
  const stale = [];
  for (let i = 0; i < 20; i++) stale.push(await call(5730));
  const placedC = (R.placements.get(83) || []).length;
  check(stale.every((r) => r.status === 200) && A.activeCalls() + B.activeCalls() - a0 - b0 === 20 && placedC === 0,
    "the console's view says the loggers are offline (late heartbeats); they answer the router — calls are still placed, none on the dead one",
    `${stale.filter((r) => r.status === 200).length} of 20 answered, dead logger got ${placedC}`);

  R.stop();
  for (const s of socks) s.destroy();
  await A.stop(); await B.stop();
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(fails ? `\n${fails} failed` : '\nall passed');
  process.exit(fails ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(2); });
