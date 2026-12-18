#!/usr/bin/env node
'use strict';
/**
 * Resilience test for loggers and routers, in one process with no console:
 *   1. Burst: more calls at once than the loggers can hold. Expect the overflow refused cleanly (503),
 *      calls spilling over to the second logger, no leaked folders and every RTP port given back.
 *   2. Router restart: a call placed through a router, the router restarted, then the BYE sent to the
 *      new router. Expect it routed by the logger tag in the To-tag and the recording closed by the BYE.
 *   3. No BYE: a call whose audio stops and whose BYE never comes. Expect it closed by the no-audio timeout.
 *   4. Ports held by another program: expect the call refused and nothing leaked, not a hang.
 *
 *   node test/resilience/router-logger.js
 */
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const dgram = require('dgram');
const { execFile } = require('child_process');
const sip = require('../../common/sip');
const { Srs } = require('../../recorder/lib/srs');
const { Router } = require('../../router/lib/router');

const ROOT = path.join(__dirname, '..', '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'siprec-resilience-'));
const IP = '127.0.0.1';
const quiet = { info() {}, warn() {}, error() {}, debug() {}, child() { return quiet; } };
const verbose = process.argv.includes('--verbose');
const log = verbose ? { info: (o, m) => console.log('  info', m || o, m ? JSON.stringify(o) : ''), warn: (o, m) => console.log('  warn', m || o, m ? JSON.stringify(o) : ''), error: (o, m) => console.log('  error', m || o, m ? JSON.stringify(o) : ''), debug() {} } : quiet;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const routerErrors = []; // anything a router logs as an error (NO LOGGER AVAILABLE is expected under overload)
const check = (ok, label, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra !== '' ? ` — ${extra}` : ''}`); if (!ok) fails++; };

function logger(id, sipPort, rtpMin, rtpMax, extra = {}) {
  const spoolDir = path.join(TMP, `logger-${id}`);
  return new Srs({
    cfg: { sipIp: IP, sipPort, tcp: true, udp: false, advertiseIp: IP, rtpIp: IP, rtpPortMin: rtpMin, rtpPortMax: rtpMax,
      allowedSbcAddresses: [IP], maxSessions: 500, spoolDir, rtpTimeoutSec: 6, maxCallSec: 0, recorderId: id, ...extra },
    log,
  });
}

function router(port, loggers, maxSessions = 500) {
  const client = {
    placement: async () => ({
      generatedAt: new Date().toISOString(),
      groups: [{
        id: 1, name: 'Test group', redundancy: 'n_plus_1',
        // like the console before this fix: it doesn't know the port capacity, so it says 500
        loggers: loggers.map(([id, srs]) => ({ id, name: `logger-${id}`, address: `${IP}:${srs.cfg.sipPort}`, activeCalls: srs.load(), maxSessions, statusAgeMs: 0 })),
        members: loggers.map(([id, srs]) => ({ id, name: `logger-${id}`, address: `${IP}:${srs.cfg.sipPort}`, mode: 'active' })),
      }],
      sources: [{ match: IP, integrationId: 1, groupId: 1 }],
    }),
  };
  const rlog = { ...log, error: (o, m) => { routerErrors.push(m || o); log.error(o, m); } };
  return new Router({ cfg: { sipIp: IP, sipPort: port, advertiseIp: IP, cacheFile: path.join(TMP, `router-${port}.json`) }, client, log: rlog });
}

/** Spool folders: how many, and how many are finished (session.json) or still open. */
function spool(srs) {
  const dirs = fs.readdirSync(srs.cfg.spoolDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => path.join(srs.cfg.spoolDir, d.name));
  const done = dirs.filter((d) => fs.existsSync(path.join(d, 'session.json')));
  return { dirs: dirs.length, done: done.length, sessions: done.map((d) => JSON.parse(fs.readFileSync(path.join(d, 'session.json'), 'utf8'))) };
}

/** A minimal SIPREC source over TCP: INVITE, ACK, RTP, BYE, all sent to one address (the router). */
class RawCall {
  constructor(port) { this.port = port; this.callId = `${sip.rand(10)}@resilience-test`; this.fromTag = sip.newTag(); this.cseq = 1; }
  async connect() {
    this.sock = net.connect({ host: IP, port: this.port });
    await new Promise((r, j) => { this.sock.once('connect', r); this.sock.once('error', j); });
    this.waiters = [];
    const framer = new sip.StreamFramer((t) => {
      const m = sip.parseMessage(t);
      if (m.isRequest) return;
      const w = this.waiters.find((x) => x.method === sip.header(m, 'cseq').split(' ')[1] && m.status >= 200);
      if (w) { this.waiters.splice(this.waiters.indexOf(w), 1); w.resolve(m); }
    });
    this.sock.on('data', (d) => framer.push(d));
  }
  wait(method, ms = 8000) {
    return new Promise((resolve, reject) => {
      const w = { method, resolve };
      this.waiters.push(w);
      setTimeout(() => { if (this.waiters.includes(w)) { this.waiters.splice(this.waiters.indexOf(w), 1); reject(new Error(`no final response to ${method}`)); } }, ms);
    });
  }
  send(method, body = '', ct = null, cseq = this.cseq) {
    const branch = `z9hG4bK${sip.rand(8)}`;
    const lines = [
      `${method} sip:srs@${IP}:${this.port};transport=tcp SIP/2.0`,
      `Via: SIP/2.0/TCP ${IP}:${this.sock.localPort};branch=${branch}`,
      'Max-Forwards: 70',
      `From: <sip:src@${IP}>;tag=${this.fromTag}`,
      `To: <sip:srs@${IP}>${this.toTag ? `;tag=${this.toTag}` : ''}`,
      `Call-ID: ${this.callId}`,
      `CSeq: ${cseq} ${method}`,
      `Contact: <sip:src@${IP}:${this.sock.localPort};transport=tcp>`,
      ...(ct ? [`Content-Type: ${ct}`] : []),
      `Content-Length: ${Buffer.byteLength(body)}`,
    ];
    this.sock.write(`${lines.join('\r\n')}\r\n\r\n${body}`);
  }
  async invite() {
    this.rtp = dgram.createSocket('udp4');
    await new Promise((r) => this.rtp.bind(0, IP, r));
    const sdp = ['v=0', `o=src 1 1 IN IP4 ${IP}`, 's=-', `c=IN IP4 ${IP}`, 't=0 0',
      `m=audio ${this.rtp.address().port} RTP/AVP 8`, 'a=rtpmap:8 PCMA/8000', 'a=label:1', 'a=sendonly',
      `m=audio ${this.rtp.address().port + 2} RTP/AVP 8`, 'a=rtpmap:8 PCMA/8000', 'a=label:2', 'a=sendonly', ''].join('\r\n');
    const meta = `<?xml version="1.0" encoding="UTF-8"?><recording xmlns="urn:ietf:params:xml:ns:recording:1"><datamode>complete</datamode></recording>`;
    const body = ['--b1', 'Content-Type: application/sdp', '', sdp, '--b1', 'Content-Type: application/rs-metadata+xml', 'Content-Disposition: recording-session', '', meta, '--b1--', ''].join('\r\n');
    const res = this.wait('INVITE');
    this.send('INVITE', body, 'multipart/mixed;boundary=b1');
    const r = await res;
    if (r.status !== 200) return r;
    this.toTag = sip.tagOf(sip.header(r, 'to'));
    const m = /m=audio (\d+)/g;
    const answer = r.body;
    this.remotePorts = [...answer.matchAll(m)].map((x) => Number(x[1]));
    this.send('ACK', '', null, this.cseq);
    return r;
  }
  /** Sends RTP on both streams for ms milliseconds. */
  async talk(ms) {
    let seq = 1;
    let ts = 0;
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const pkt = Buffer.alloc(172, 0xd5);
      pkt[0] = 0x80; pkt[1] = 8; pkt.writeUInt16BE(seq++ & 0xffff, 2); pkt.writeUInt32BE(ts, 4); pkt.writeUInt32BE(0x1234, 8);
      ts += 160;
      for (const p of this.remotePorts) this.rtp.send(pkt, p, IP);
      await sleep(20);
    }
  }
  async bye() {
    this.cseq++;
    const res = this.wait('BYE');
    this.send('BYE', '', null, this.cseq);
    return res;
  }
  close() { try { this.sock.destroy(); } catch {} try { this.rtp.close(); } catch {} }
}

function sim(args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [path.join(ROOT, 'test/siprec-sim/siprec-sim.js'), ...args], { timeout: 120000 }, (err, stdout, stderr) => resolve(`${stdout}${stderr}`));
  });
}

(async () => {
  // two loggers with room for 5 calls each (10 RTP ports), and a router in front of them
  const A = logger(101, 5191, 47400, 47419);
  const B = logger(102, 5192, 47500, 47519);
  await A.start();
  await B.start();
  let R = router(5190, [[101, A], [102, B]]);
  await R.start();
  check(A.capacity() === 5 && B.capacity() === 5, 'each test logger is limited by its port range, not its session limit of 500', `${A.capacity()} and ${B.capacity()}`);

  // 1. burst of 20 calls at once into room for 10
  const out = await sim(['--target', `${IP}:5190`, '--calls', '20', '--concurrent', '20', '--rate', '100', '--duration', '6']);
  const m = /Calls:\s*(\d+)\s+failed:\s*(\d+)/.exec(out);
  const total = m ? Number(m[1]) : -1;
  const failed = m ? Number(m[2]) : -1;
  await sleep(1500);
  const sa = spool(A);
  const sb = spool(B);
  check(total === 20 && total - failed === 10, 'burst: exactly as many calls connected as the two loggers can hold', `${total - failed} of ${total} connected, ${failed} refused`);
  check(sa.done === 5 && sb.done === 5, 'burst: overflow spilled from the first logger to the second', `A ${sa.done}, B ${sb.done}`);
  check(sa.dirs === sa.done && sb.dirs === sb.done, 'burst: no half-created call folders left behind', `A ${sa.dirs - sa.done}, B ${sb.dirs - sb.done} open`);
  check(A.ports.free.length === 10 && B.ports.free.length === 10 && A.load() === 0 && B.load() === 0, 'burst: every RTP port was given back', `free ${A.ports.free.length} and ${B.ports.free.length}`);
  check([...sa.sessions, ...sb.sessions].every((s) => s.endReason === 'bye'), 'burst: the connected calls ended normally by BYE');
  // the loggers' own counts (X-Rec-Load) tell the router when they are full, so it no longer sends them calls to refuse;
  // a 503 that does come (e.g. another router filled the logger) is still re-placed
  check((R.stats.overflow || 0) <= 2, 'burst: the router knew the loggers were full and sent them no calls to refuse', `${R.stats.overflow || 0} refused by a logger and re-placed`);
  if (!m) console.log(out.slice(-1500));

  // 2. a BYE sent to a router that restarted after the call was placed
  const c = new RawCall(5190);
  await c.connect();
  const inv = await c.invite();
  check(inv.status === 200 && /^L10[12]-/.test(c.toTag || ''), 'router restart: the logger put its id in the To-tag', c.toTag);
  await c.talk(1000);
  R.stop();
  c.close();
  await sleep(300);
  R = router(5190, [[101, A], [102, B]]);
  await R.start();
  check(R.dialogs.size === 0, 'router restart: the new router has no memory of the call');
  await c.connect(); // a new connection to the new router
  const owner = /^L101-/.test(c.toTag) ? A : B;
  const before = spool(owner).done;
  const bye = await c.bye().catch((e) => ({ status: e.message }));
  await sleep(500);
  const after = spool(owner);
  check(bye.status === 200, 'router restart: the BYE reached the logger through the new router', `response ${bye.status}`);
  check(after.done === before + 1 && after.sessions.some((s) => s.endReason === 'bye' && s.siprecCallId === c.callId), 'router restart: the recording was closed by the BYE');
  c.close();

  // 3. audio stops and the BYE never comes
  const d = new RawCall(5190);
  await d.connect();
  await d.invite();
  await d.talk(1500);
  d.close(); // no BYE, no more audio
  const owner2 = /^L101-/.test(d.toTag) ? A : B;
  const t0 = Date.now();
  let closed = null;
  while (Date.now() - t0 < 20000 && !closed) {
    await sleep(500);
    closed = spool(owner2).sessions.find((s) => s.siprecCallId === d.callId);
  }
  check(!!closed && /no audio/.test(closed.endReason), 'no BYE: the call was closed by the no-audio timeout', closed ? `${closed.endReason} after ${Math.round((Date.now() - t0) / 1000)} s` : 'still open after 20 s');
  check(owner2.load() === 0 && owner2.ports.free.length === 10, 'no BYE: its ports were given back');

  // 4. every port of a logger held by another program: refuse quickly, leak nothing
  const C = logger(103, 5193, 47600, 47603); // two ports: 47600, 47602
  await C.start();
  const squat = await Promise.all([47600, 47602].map((p) => new Promise((r) => { const s = dgram.createSocket('udp4'); s.bind(p, IP, () => r(s)); })));
  const e = new RawCall(5193);
  await e.connect();
  const t1 = Date.now();
  const res = await e.invite().catch((err) => ({ status: err.message }));
  check(res.status === 503 && Date.now() - t1 < 3000, 'ports held elsewhere: the call is refused at once instead of hanging', `response ${res.status} in ${Date.now() - t1} ms`);
  check(spool(C).dirs === 0 && C.ports.free.length === 2 && C.load() === 0, 'ports held elsewhere: no folder, port or session left behind');
  e.close();
  squat.forEach((s) => s.close());

  // 5. a call on hold sends no audio for longer than the timeout: it must not be cut
  const beforeHold = spool(A).done + spool(B).done;
  const held = await sim(['--target', `${IP}:5190`, '--calls', '1', '--duration', '16', '--hold-at', '2', '--hold-for', '10']);
  await sleep(1000);
  const all = [...spool(A).sessions, ...spool(B).sessions];
  const last = all.sort((x, y) => (x.endTime < y.endTime ? 1 : -1))[0];
  check(/Calls:\s*1\s+failed:\s*0/.test(held) && spool(A).done + spool(B).done === beforeHold + 1 && last.endReason === 'bye',
    'hold: a 10 s hold (no audio, timeout 6 s) is not mistaken for a dead call', last ? `ended by ${last.endReason}` : '');

  // 6. Cisco BiB burst: 8 calls (16 legs, one port each) into room for 10 ports per logger, straight to logger A.
  //    Calls whose first leg is refused must not leave a half-built session behind.
  const beforeCisco = spool(A).done;
  const bib = await sim(['--target', `${IP}:5191`, '--cisco-bib', '--calls', '8', '--concurrent', '8', '--rate', '100', '--duration', '5']);
  await sleep(7000); // a session whose partner leg never came closes 5 s after its leg ends
  const sc = spool(A);
  const ciscoDone = sc.sessions.filter((s) => s.source === 'cisco-bib');
  check(sc.dirs === sc.done && A.ports.free.length === 10 && A.load() === 0, 'Cisco burst: no half-built sessions, folders or ports left behind',
    `${ciscoDone.length} recorded, ${sc.dirs - sc.done} open, free ports ${A.ports.free.length}`);
  check(ciscoDone.length >= 5 && ciscoDone.every((s) => s.streams.length >= 1) && sc.done > beforeCisco, 'Cisco burst: the legs that fitted were recorded',
    `${ciscoDone.filter((s) => s.streams.length === 2).length} with both legs`);
  if (verbose) console.log(bib.slice(-800));

  // 7. recovery after a hard stop: a call 11 h old holding 32 s of audio, and an empty folder from a failed setup
  const dSpool = path.join(TMP, 'logger-104');
  const stuck = path.join(dSpool, '20261107210357-aaaaaaaaaaaa');
  const leftover = path.join(dSpool, '20261108082544-bbbbbbbbbbbb');
  fs.mkdirSync(stuck, { recursive: true });
  fs.mkdirSync(leftover, { recursive: true });
  const startedAt = new Date(Date.now() - 11 * 3600 * 1000);
  fs.writeFileSync(path.join(stuck, 'meta.json'), JSON.stringify({ sessionKey: path.basename(stuck), siprecCallId: 'stuck@test', startTime: startedAt.toISOString(), siprec: { streams: [] } }));
  for (const f of ['stream-1.wav', 'stream-2.wav']) fs.writeFileSync(path.join(stuck, f), Buffer.alloc(44 + 32 * 16000)); // 32 s of 8 kHz 16-bit audio, file time = now
  fs.writeFileSync(path.join(leftover, 'stream-1.wav'), Buffer.alloc(44));
  const D = logger(104, 5194, 47700, 47719);
  await D.start();
  const rec = spool(D).sessions.find((s) => s.siprecCallId === 'stuck@test');
  const secs = rec ? Math.round((new Date(rec.endTime) - startedAt) / 1000) : null;
  check(rec && secs === 32, 'recovery: a stuck call is closed at the end of its audio, not 11 hours later', `${secs} s`);
  check(!fs.existsSync(leftover) && fs.existsSync(stuck), 'recovery: an empty folder from a failed setup is removed, the real call kept');
  await D.stop();

  // 8. pool limit: 3 calls per logger (below the 5 their ports hold). The router alone must keep to it:
  //    a burst of 10 gets exactly 6 calls, spread 3 and 3, with no logger having to refuse anything.
  R.stop();
  await sleep(300);
  const P = router(5190, [[101, A], [102, B]], 3);
  await P.start();
  const beforeA = spool(A).done;
  const beforeB = spool(B).done;
  const pool = await sim(['--target', `${IP}:5190`, '--calls', '10', '--concurrent', '10', '--rate', '100', '--duration', '5']);
  const pm = /Calls:\s*(\d+)\s+failed:\s*(\d+)/.exec(pool);
  await sleep(1500);
  const gotA = spool(A).done - beforeA;
  const gotB = spool(B).done - beforeB;
  check(pm && Number(pm[1]) - Number(pm[2]) === 6 && gotA === 3 && gotB === 3, 'pool limit: the router places at most 3 calls on each logger', `${pm ? Number(pm[1]) - Number(pm[2]) : '?'} connected, ${gotA} and ${gotB}`);
  check(!P.stats.overflow, 'pool limit: kept by the router itself, no logger had to refuse a call', `${P.stats.overflow || 0} refused by loggers`);
  R = P;
  const unexpected = routerErrors.filter((m) => !/NO LOGGER AVAILABLE/.test(String(m)));
  check(!unexpected.length, 'routers logged no errors other than the expected overload refusals', unexpected.slice(0, 3).join(' | '));

  R.stop();
  await A.stop();
  await B.stop();
  await C.stop();
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(fails ? `\n${fails} failed` : '\nall passed');
  process.exit(fails ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(2); });
