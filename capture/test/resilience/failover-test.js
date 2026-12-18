#!/usr/bin/env node
'use strict';
/**
 * Mid-call failover, in one process with no console: two loggers and a router; calls placed through the router
 * (a SIPREC call and a Cisco Built-in-Bridge call, from the call simulator acting as SBC / CUCM); the logger
 * recording them crashes mid-call (connections reset, no clean shutdown). Expect:
 *   - the router notices within about 10 s and moves both calls to the other logger
 *   - the source accepts the re-INVITE and sends the rest of the audio there; the BYE arrives there too
 *   - both legs of the Cisco call land on the same new logger, as one recording
 *   - the new recordings say they continue the failed logger's; the failed logger's part is recovered from its spool
 *
 *   node test/resilience/failover-test.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { Srs } = require('../../recorder/lib/srs');
const { Router } = require('../../router/lib/router');

const ROOT = path.join(__dirname, '..', '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'siprec-failover-'));
const IP = '127.0.0.1';
const quiet = { info() {}, warn() {}, error() {}, debug() {}, child() { return quiet; } };
const events = [];
const rlog = { info: (o, m) => events.push(['info', m || o, o]), warn: (o, m) => events.push(['warn', m || o, o]), error: (o, m) => events.push(['error', m || o, o]), debug() {} };
let fails = 0;
const check = (ok, label, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra !== '' ? ` — ${extra}` : ''}`); if (!ok) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function logger(id, port, rtp) {
  const s = new Srs({
    cfg: { sipIp: IP, sipPort: port, tcp: true, udp: false, advertiseIp: IP, rtpIp: IP, rtpPortMin: rtp, rtpPortMax: rtp + 39,
      allowedSbcAddresses: [IP], maxSessions: 50, spoolDir: path.join(TMP, `logger-${id}`), rtpTimeoutSec: 30, maxCallSec: 0, recorderId: id },
    log: quiet,
  });
  s.conns = new Set();
  return s;
}
/** A crash: connections reset, sockets gone, nothing finished or written. */
function crash(s) {
  for (const c of s.conns) c.destroy();
  s.tcp.close();
  clearInterval(s.watchdogTimer);
  for (const x of new Set([...s.sessions.values()].map((v) => v.group || v))) {
    for (const st of x.streams || []) {
      if (!st.writer) continue;
      st.writer.detach();
      try { st.sock.close(); } catch { /* closed */ }
    }
  }
  s.sessions.clear();
}
const sessionsIn = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).map((d) => path.join(dir, d)).filter((d) => fs.existsSync(path.join(d, 'session.json')))
  .map((d) => JSON.parse(fs.readFileSync(path.join(d, 'session.json'), 'utf8'))) : []);

(async () => {
  const A = logger(301, 5197, 48700);
  const B = logger(302, 5198, 48760);
  for (const s of [A, B]) { await s.start(); s.tcp.on('connection', (c) => s.conns.add(c)); }
  const byId = { 301: A, 302: B };
  const lastLive = {};
  let bFull = true; // until A crashes, B looks full: Cisco legs are placed by hashing, so this keeps the setup on A
  const client = {
    placement: async () => ({
      generatedAt: new Date().toISOString(),
      groups: [{
        id: 1, name: 'Failover group', redundancy: 'n_plus_1',
        loggers: [[301, A], [302, B]].map(([id, s]) => ({ id, name: `logger-${id}`, address: `${IP}:${s.cfg.sipPort}`, activeCalls: s === A ? 0 : (bFull ? 50 : 5), maxSessions: 50, statusAgeMs: 0 })),
        members: [[301, A], [302, B]].map(([id, s]) => ({ id, name: `logger-${id}`, address: `${IP}:${s.cfg.sipPort}`, mode: 'active' })),
      }],
      sources: [{ match: IP, integrationId: 1, groupId: 1 }],
    }),
    // what the console would answer: the Call-IDs in the logger's last heartbeat
    liveCalls: async (id) => ({ callIds: lastLive[id] || [] }),
  };
  const R = new Router({ cfg: { sipIp: IP, sipPort: 5199, advertiseIp: IP, cacheFile: path.join(TMP, 'router.json') }, client, log: rlog });
  await R.start();

  // one SIPREC call and one Cisco BiB call, 24 s each; the view makes logger A the least loaded, so both land there
  const sim = (args) => spawn(process.execPath, [path.join(ROOT, 'test/siprec-sim/siprec-sim.js'), '--target', `${IP}:5199`, '--duration', '24', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  const out = { siprec: '', bib: '' };
  const p1 = sim(['--calls', '1']);
  const p2 = sim(['--calls', '1', '--cisco-bib']);
  p1.stdout.on('data', (d) => { out.siprec += d; });
  p2.stdout.on('data', (d) => { out.bib += d; });
  const done = Promise.all([p1, p2].map((p) => new Promise((r) => p.on('exit', r))));
  await sleep(7000);
  lastLive[301] = A.liveCalls().flatMap((c) => c.callIds);
  check(A.activeCalls() === 2 && lastLive[301].length === 3, 'setup: both calls (1 SIPREC + 2 Cisco legs) are on logger A', `${A.activeCalls()} calls, ${lastLive[301].length} legs`);
  const activeStreams = [...new Set([...A.sessions.values()].map((s) => s.group || s))].flatMap((s) => s.streams.filter((st) => st.writer));
  const beforeRemoval = activeStreams.map((st) => st.writer.stats.received);
  A.cfg.allowedSbcAddresses = [];
  await sleep(2000);
  check(activeStreams.length === 4 && activeStreams.every((st, i) => st.writer.stats.received > beforeRemoval[i] + 50),
    'SIPREC and both Cisco legs continue receiving audio after their source is removed');
  A.cfg.allowedSbcAddresses = [IP];
  bFull = false;
  await R.refreshView();
  const t0 = Date.now();
  crash(A);
  // wait for the move
  let moved = 0;
  while (Date.now() - t0 < 20000) {
    await sleep(250);
    moved = events.filter((e) => /call moved/.test(e[1])).length;
    if (moved >= 3) break;
  }
  const took = ((Date.now() - t0) / 1000).toFixed(1);
  check(moved === 3, 'failover: the router moved all three legs to logger B', `${moved} moved after ${took} s`);
  check(Number(took) <= 10, 'failover: within 10 seconds of the crash', `${took} s`);
  check(B.activeCalls() === 2, 'failover: logger B now records both calls (the Cisco legs as one call)', `${B.activeCalls()} call(s)`);
  await done;
  await sleep(6500); // Cisco sessions close shortly after their last leg
  const onB = sessionsIn(B.cfg.spoolDir);
  const sipB = onB.find((s) => !s.cisco);
  const bibB = onB.find((s) => s.cisco);
  check(/Calls: 1\s+failed: 0/.test(out.siprec) && /Calls: 2\s+failed: 0/.test(out.bib), 'source: the calls carried on to their end without failing');
  check(sipB && sipB.endReason === 'bye' && sipB.takeover && sipB.takeover.fromLogger === 301, 'SIPREC: the rest of the call is recorded on B, ended by the source\'s BYE, marked as continuing logger A\'s recording',
    sipB ? `${sipB.endReason}, takeover from ${sipB.takeover && sipB.takeover.fromLogger}` : 'missing');
  check(sipB && sipB.streams.every((s) => s.stats.received > 300), 'SIPREC: audio arrived at B after the move', sipB ? sipB.streams.map((s) => `${s.label}: ${s.stats.received} packets`).join(', ') : '');
  check(bibB && bibB.streams.length === 2 && bibB.streams.every((s) => s.stats.received > 300) && bibB.takeover, 'Cisco BiB: both legs moved together into one recording on B, with audio', bibB ? bibB.streams.map((s) => `${s.label}: ${s.stats.received}`).join(', ') : 'missing');
  // the failed logger's part: recovered from its spool when it starts again
  const A2 = logger(301, 5197, 48700);
  await A2.start();
  await A2.stop();
  const onA = sessionsIn(A.cfg.spoolDir);
  check(onA.length === 2 && onA.every((s) => /recovered/.test(s.endReason)), 'logger A\'s part of both calls is recovered from its spool when it comes back', `${onA.length} recovered`);
  check(sipB && onA.some((s) => s.sipCallId === sipB.sipCallId), 'the two segments of the SIPREC call share its Call-ID (the console links them)');
  check(R.failover.stats.failovers === 1 && R.failover.stats.notMoved === 0, 'router stats: one failover, nothing left unmoved');

  R.stop();
  await B.stop();
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(fails ? `\n${fails} failed` : '\nall passed');
  process.exit(fails ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(2); });
