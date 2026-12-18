#!/usr/bin/env node
'use strict';
/**
 * How far a logger falls behind when a burst of calls arrives (the 09 Nov 08:54 test: audio handled 6–8 s late,
 * recordings flagged "incomplete" though nothing was lost). One logger in this process, the calls from a separate
 * process (test/siprec-sim, Cisco BiB, G.711) so the sender does not compete for this event loop:
 *   - the logger's event loop never stalls for long (worst delay measured while the calls set up and run)
 *   - every stream's first packet is handled promptly after the call is answered (late start)
 *   - the recordings are as long as the calls, and none is flagged incomplete
 *
 *   node test/resilience/logger-lag-test.js [--calls 130] [--codec pcmu|opus]
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { monitorEventLoopDelay } = require('perf_hooks');
const { Srs } = require('../../recorder/lib/srs');
const quality = require('../../server/services/quality');

const ROOT = path.join(__dirname, '..', '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'siprec-lag-'));
const IP = '127.0.0.1';
const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? Number(process.argv[i + 1]) : d; };
const CALLS = arg('calls', 130);
const CODEC = (() => { const i = process.argv.indexOf('--codec'); return i >= 0 ? process.argv[i + 1] : 'pcmu'; })(); // opus: decoded at the end of each call
const DURATION = 20;
const errs = {};
const quiet = { info() {}, warn: (o, m) => { const k = 'W ' + (m || o); errs[k] = (errs[k] || 0) + 1; }, error: (o, m) => { const k = 'E ' + (m || o) + (o && o.err ? ' :: ' + o.err : ''); errs[k] = (errs[k] || 0) + 1; }, debug() {}, child() { return quiet; } };
process.on('exit', () => { for (const [k, v] of Object.entries(errs)) console.log('  ', v, k.slice(0, 200)); });
let fails = 0;
const check = (ok, label, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra !== '' ? ` — ${extra}` : ''}`); if (!ok) fails++; };

(async () => {
  try { os.setPriority(os.constants.priority.PRIORITY_ABOVE_NORMAL); } catch { /* normal */ } // as recorder/index.js does
  const L = new Srs({
    cfg: { sipIp: IP, sipPort: 5810, tcp: true, udp: false, advertiseIp: IP, rtpIp: IP, rtpPortMin: 30000, rtpPortMax: 30000 + CALLS * 4 + 40, allowedSbcAddresses: [IP],
      maxSessions: CALLS + 10, spoolDir: path.join(TMP, 'spool'), rtpTimeoutSec: 30, maxCallSec: 0, recorderId: 91 },
    log: quiet,
  });
  await L.start();
  const h = monitorEventLoopDelay({ resolution: 10 });
  h.enable();
  let worst = 0;
  let last = Date.now();
  const tick = setInterval(() => { const now = Date.now(); worst = Math.max(worst, now - last - 100); last = now; }, 100);

  const t0 = Date.now();
  const sim = spawn(process.execPath, [path.join(ROOT, 'test/siprec-sim/siprec-sim.js'), '--target', `${IP}:5810`, '--cisco-bib', '--calls', String(CALLS), '--concurrent', String(CALLS),
    '--rate', '500', '--duration', String(DURATION), '--codec', CODEC, '--audio-a', 'tone:440', '--audio-b', 'tone:660', '--talk', 'off'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  sim.stdout.on('data', (d) => { out += d; });
  sim.stderr.on('data', (d) => { out += d; });
  await new Promise((r) => sim.on('exit', r));
  // Cisco sessions close shortly after their last leg
  for (let i = 0; i < 40 && L.activeCalls() > 0; i++) await new Promise((r) => setTimeout(r, 250));
  // finishing (hashing, session.json) runs in the background: wait until every call has its session.json
  const done = () => fs.readdirSync(L.cfg.spoolDir).filter((d) => fs.existsSync(path.join(L.cfg.spoolDir, d, 'session.json'))).length;
  // (Opus: each stream is decoded first, a few at a time) — stop when every call is done or nothing moved for 30 s
  for (let i = 0, prev = -1, still = 0; i < 1200; i++) { await new Promise((r) => setTimeout(r, 500)); const n = done(); if (n >= CALLS) break; still = n === prev ? still + 1 : 0; if (still > 60) break; prev = n; }
  const finishedAfter = Date.now() - t0;
  clearInterval(tick);
  h.disable();

  const dir = L.cfg.spoolDir;
  const sessions = fs.readdirSync(dir).map((d) => path.join(dir, d, 'session.json')).filter((f) => fs.existsSync(f)).map((f) => JSON.parse(fs.readFileSync(f, 'utf8')));
  const late = sessions.flatMap((s) => s.streams.map((st) => (st.stats && st.stats.firstPacketMs != null ? st.stats.firstPacketMs - st.stats.joinMs : null))).filter((x) => x != null).sort((a, b) => a - b);
  const p = (q) => late[Math.min(late.length - 1, Math.floor(q * late.length))];
  const flags = sessions.map((s) => (quality.assess(s, { minCoveragePct: 90, lateStartSec: 5 }, Math.max(...s.streams.map((x) => x.durationMs || 0))) || {}).flag);
  const incomplete = flags.filter((f) => f === 'incomplete').length;
  const lengths = sessions.map((s) => Math.max(...s.streams.map((x) => x.durationMs || 0))).sort((a, b) => a - b);
  console.log(`  ${CALLS} BiB calls (${CALLS * 2} legs, ${CODEC}) in ${((Date.now() - t0) / 1000).toFixed(0)} s; sim: ${(/Calls:[^\n]*/.exec(out) || ['?'])[0]}`);
  console.log(`  all recordings ready for upload ${(finishedAfter / 1000).toFixed(0)} s after the first call`);
  console.log(`  event loop: worst stall ${worst} ms, p99 ${(h.percentile(99) / 1e6).toFixed(0)} ms, max ${(h.max / 1e6).toFixed(0)} ms`);
  console.log(`  first packet after answer: median ${p(0.5)} ms, p95 ${p(0.95)} ms, worst ${late[late.length - 1]} ms`);
  console.log(`  recording length: ${lengths[0]}–${lengths[lengths.length - 1]} ms for ${DURATION * 1000} ms calls`);
  check(sessions.length === CALLS, 'every call recorded', `${sessions.length} of ${CALLS}`);
  check(worst < 1000, 'the logger\'s event loop never stalls for a second or more', `${worst} ms`);
  // from the answer to the first packet handled: mostly the sender's own reaction (one process sending 260 streams)
  check(p(0.95) < 2000, 'audio is handled within 2 s of the answer (95% of streams)', `${p(0.95)} ms`);
  check(incomplete === 0, 'no recording flagged incomplete', `${incomplete} of ${sessions.length}`);
  check(lengths[lengths.length - 1] < DURATION * 1000 + 3000, 'recordings are as long as the calls (not stretched by a lagging logger)', `longest ${lengths[lengths.length - 1]} ms`);
  await L.stop();
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(fails ? `\n${fails} failed` : '\nall passed');
  process.exit(fails ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(2); });
