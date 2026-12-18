#!/usr/bin/env node
'use strict';
/**
 * A busy logger is not a failed one (what went wrong in the 09 Nov load test):
 *   - a logger that stops answering probes for 12 s but keeps its connection open is NOT failed over, and its calls
 *     stay where they are
 *   - one that goes completely silent on an open connection (hung) for longer than the grace period IS failed over
 *   - G.722 / G.729 / Opus decoding at the end of calls runs a few at a time, however many calls end together
 *
 *   node test/resilience/busy-logger-test.js
 */
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const sip = require('../../common/sip');
const { Srs } = require('../../recorder/lib/srs');
const { Router } = require('../../router/lib/router');
const codecs = require('../../recorder/lib/codecs');
const { wavHeader } = require('../../recorder/lib/stream-writer');

const ROOT = path.join(__dirname, '..', '..');
const FFMPEG = path.join(ROOT, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'siprec-busy-'));
const IP = '127.0.0.1';
const quiet = { info() {}, warn() {}, error() {}, debug() {}, child() { return quiet; } };
let fails = 0;
const check = (ok, label, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra !== '' ? ` — ${extra}` : ''}`); if (!ok) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const logger = (id, port, rtp) => new Srs({
  cfg: { sipIp: IP, sipPort: port, tcp: true, udp: false, advertiseIp: IP, rtpIp: IP, rtpPortMin: rtp, rtpPortMax: rtp + 39, allowedSbcAddresses: [IP],
    maxSessions: 10, spoolDir: path.join(TMP, `L${id}`), rtpTimeoutSec: 0, maxCallSec: 0, recorderId: id },
  log: quiet,
});

/** A SIPREC call through the router (no audio needed). */
async function call(routerPort) {
  const sock = net.connect({ host: IP, port: routerPort });
  await new Promise((r) => sock.once('connect', r));
  const waiters = [];
  const framer = new sip.StreamFramer((t) => { const m = sip.parseMessage(t); if (!m.isRequest && m.status >= 200) { const w = waiters.shift(); if (w) w(m); } else if (m.isRequest) sock.write(sip.buildResponse(m, 200, 'OK')); });
  sock.on('data', (d) => framer.push(d));
  const callId = `${sip.rand(10)}@busy-test`;
  const sdp = ['v=0', `o=sbc 1 1 IN IP4 ${IP}`, 's=-', `c=IN IP4 ${IP}`, 't=0 0', 'm=audio 40000 RTP/AVP 0', 'a=label:1', 'a=sendonly', 'm=audio 40002 RTP/AVP 0', 'a=label:2', 'a=sendonly', ''].join('\r\n');
  const meta = '<?xml version="1.0" encoding="UTF-8"?><recording xmlns="urn:ietf:params:xml:ns:recording:1"><datamode>complete</datamode></recording>';
  const body = ['--b1', 'Content-Type: application/sdp', '', sdp, '--b1', 'Content-Type: application/rs-metadata+xml', 'Content-Disposition: recording-session', '', meta, '--b1--', ''].join('\r\n');
  const head = [`INVITE sip:srs@${IP}:${routerPort};transport=tcp SIP/2.0`, `Via: SIP/2.0/TCP ${IP}:${sock.localPort};branch=z9hG4bK${sip.rand(8)}`, 'Max-Forwards: 70',
    `From: <sip:sbc@${IP}>;tag=${sip.newTag()}`, `To: <sip:srs@${IP}>`, `Call-ID: ${callId}`, 'CSeq: 1 INVITE', `Contact: <sip:sbc@${IP}:${sock.localPort};transport=tcp>`,
    'Content-Type: multipart/mixed;boundary=b1', `Content-Length: ${Buffer.byteLength(body)}`];
  const r = new Promise((res) => waiters.push(res));
  sock.write(`${head.join('\r\n')}\r\n\r\n${body}`);
  return { res: await r, sock, callId };
}

(async () => {
  const A = logger(71, 5610, 47800);
  const B = logger(72, 5620, 47900);
  await A.start(); await B.start();
  const events = [];
  const rlog = { ...quiet, warn: (o, m) => events.push(['warn', m || o, o]), error: (o, m) => events.push(['error', m || o, o]), info: (o, m) => events.push(['info', m || o, o]) };
  const client = {
    placement: async () => ({
      generatedAt: new Date().toISOString(),
      groups: [{ id: 1, name: 'g', redundancy: 'n_plus_1',
        loggers: [[71, A, 0], [72, B, 5]].map(([id, s, load]) => ({ id, name: `L${id}`, address: `${IP}:${s.cfg.sipPort}`, activeCalls: load, maxSessions: 10, statusAgeMs: 0 })),
        members: [[71, A], [72, B]].map(([id, s]) => ({ id, name: `L${id}`, address: `${IP}:${s.cfg.sipPort}`, mode: 'active' })) }],
      sources: [{ match: IP, integrationId: 1, groupId: 1 }],
    }),
    liveCalls: async (id) => ({ callIds: id === 71 ? A.liveCalls().flatMap((c) => c.callIds) : [] }),
  };
  const R = new Router({ cfg: { sipIp: IP, sipPort: 5630, advertiseIp: IP, cacheFile: path.join(TMP, 'r.json') }, client, log: rlog });
  await R.start();

  const c1 = await call(5630);
  check(c1.res.status === 200 && A.activeCalls() === 1, 'call placed on logger A');

  // 1. A is busy: it ignores probes for 12 s, but its connection stays open and it keeps answering other things
  const real = A.onText.bind(A);
  let busyUntil = Date.now() + 12000;
  A.onText = (t, ctx) => { if (/^OPTIONS /.test(t) && Date.now() < busyUntil) { setTimeout(() => real(t, ctx), 2500); return; } real(t, ctx); }; // answers 2.5 s late
  await sleep(14000);
  const failedBusy = events.filter((e) => /LOGGER FAILED/.test(e[1]));
  const slow = events.find((e) => /slow to answer probes/.test(e[1]));
  check(!failedBusy.length && A.activeCalls() === 1 && B.activeCalls() === 0, 'a busy logger (probes answered late for 12 s, connection open) is not failed over', `${failedBusy.length} failovers`);
  check(!!slow, 'the router logs that the logger is slow, not failed', slow ? slow[1] : 'no warning');
  await sleep(3000);
  check(events.some((e) => /answering probes again/.test(e[1])), 'and notes when it answers in time again');

  // 2. A hangs: nothing at all comes from it, connection still open → failed over after the grace period
  busyUntil = 0;
  A.onText = () => {}; // silent: no answers to anything
  const t0 = Date.now();
  let moved = null;
  while (Date.now() - t0 < 40000) {
    await sleep(500);
    moved = events.find((e) => /LOGGER FAILED/.test(e[1]));
    if (moved) break;
  }
  const took = (Date.now() - t0) / 1000;
  check(moved && took >= 18 && took <= 32 && /nothing from it/.test(moved[2].reason), 'a hung logger (silent on an open connection) is failed over after the grace period', moved ? `${took.toFixed(1)} s — ${moved[2].reason}` : 'not failed over');

  R.stop();
  c1.sock.destroy();
  A.onText = real;
  await A.stop(); await B.stop();

  // 3. decoding: many calls ending together decode a few at a time
  const n = 12;
  const g722 = path.join(TMP, 'x.g722');
  require('child_process').execFileSync(FFMPEG, ['-nostdin', '-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=500:duration=4', '-ar', '16000', '-c:a', 'g722', '-f', 'g722', g722]);
  const raw = fs.readFileSync(g722);
  const jobs = [];
  for (let i = 0; i < n; i++) {
    const w = path.join(TMP, `d${i}.wav`);
    const samples = raw.length * 2;
    fs.writeFileSync(w, Buffer.concat([wavHeader(samples * 2, 16000), Buffer.alloc(samples * 2)]));
    fs.writeFileSync(`${w}.raw`, raw);
    const idx = Buffer.alloc(8 * Math.floor(raw.length / 160));
    for (let k = 0; k < idx.length / 8; k++) { idx.writeUInt32LE(k * 320, k * 8); idx.writeUInt16LE(320, k * 8 + 4); idx.writeUInt16LE(160, k * 8 + 6); }
    fs.writeFileSync(`${w}.idx`, idx);
    jobs.push(w);
  }
  let peak = 0;
  const watch = setInterval(() => { peak = Math.max(peak, codecs.decodeLoad().running); }, 5);
  const out = await Promise.all(jobs.map((w) => codecs.decodeInto(w, 'g722', FFMPEG)));
  clearInterval(watch);
  check(out.every((o) => o.samples > 60000) && peak >= 1 && peak <= codecs.DECODE_PARALLEL && codecs.decodeLoad().running === 0,
    `decoding: ${n} calls ending together decode at most ${codecs.DECODE_PARALLEL} at a time, and all complete`, `peak ${peak}`);

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(fails ? `\n${fails} failed` : '\nall passed');
  process.exit(fails ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(2); });
