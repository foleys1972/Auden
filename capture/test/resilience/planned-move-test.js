#!/usr/bin/env node
'use strict';
/**
 * Planned maintenance without call loss, in one process with no console: two loggers and a router; BT IPTrade
 * turret calls (one separated, one mixed) placed through the router land on logger A. A is then drained with
 * "move calls" (the placement view marks it evacuate). Expect:
 *   - the router asks A for each call (INFO X-Rec-Handover), B takes it over, the turret is re-INVITEd to B
 *   - A keeps recording until the turret has switched, then is released (BYE X-Rec-Moved): no gap, no loss
 *   - the turret is never sent a BYE and carries on to its own end; its later UPDATEs and BYE reach B
 *   - B's part starts from what A knew (IPTrade user, turret, sessions) and keeps the changes made after the move
 *   - the two parts share the Call-ID (the console links them); A's part ends "moved", B's is marked planned
 *   - A holds no calls afterwards, so its drain completes; a Cisco-style refusal leaves calls in place
 *
 *   node test/resilience/planned-move-test.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { Srs } = require('../../recorder/lib/srs');
const { Router } = require('../../router/lib/router');

const ROOT = path.join(__dirname, '..', '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'siprec-planned-'));
const IP = '127.0.0.1';
const quiet = { info() {}, warn() {}, error() {}, debug() {}, child() { return quiet; } };
const events = [];
const rlog = { info: (o, m) => events.push(['info', m || o, o]), warn: (o, m) => events.push(['warn', m || o, o]), error: (o, m) => events.push(['error', m || o, o]), debug() {} };
let fails = 0;
const check = (ok, label, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra !== '' ? ` — ${extra}` : ''}`); if (!ok) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DURATION = 18; // seconds per call

function logger(id, port, rtp) {
  return new Srs({
    cfg: { sipIp: IP, sipPort: port, tcp: true, udp: false, advertiseIp: IP, rtpIp: IP, rtpPortMin: rtp, rtpPortMax: rtp + 39,
      allowedSbcAddresses: [IP], maxSessions: 50, spoolDir: path.join(TMP, `logger-${id}`), rtpTimeoutSec: 30, maxCallSec: 0, recorderId: id },
    log: quiet,
  });
}
const sessionsIn = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).map((d) => path.join(dir, d)).filter((d) => fs.existsSync(path.join(d, 'session.json')))
  .map((d) => JSON.parse(fs.readFileSync(path.join(d, 'session.json'), 'utf8'))) : []);

(async () => {
  const A = logger(401, 5297, 48800);
  const B = logger(402, 5298, 48860);
  await A.start();
  await B.start();
  let draining = false; // A drained with "move calls"
  let sourcePresent = true;
  const client = {
    placement: async () => ({
      generatedAt: new Date().toISOString(),
      groups: [{
        id: 1, name: 'BT group', redundancy: 'n_plus_1',
        // before the drain only A takes calls (B looks full); after it only B
        loggers: [[401, A], [402, B]].filter(([id]) => (draining ? id === 402 : true))
          .map(([id, s]) => ({ id, name: `logger-${id}`, address: `${IP}:${s.cfg.sipPort}`, activeCalls: id === 402 && !draining ? 50 : s.activeCalls(), maxSessions: 50, statusAgeMs: 0 })),
        members: [[401, A], [402, B]].map(([id, s]) => ({ id, name: `logger-${id}`, address: `${IP}:${s.cfg.sipPort}`,
          mode: id === 401 && draining ? 'draining' : 'active', online: true, ...(id === 401 && draining && s.activeCalls() > 0 ? { evacuate: true } : {}) })),
      }],
      sources: sourcePresent ? [{ match: IP, integrationId: 7, groupId: 1 }] : [],
    }),
    liveCalls: async (id) => ({ callIds: (id === 401 ? A : B).liveCalls().flatMap((c) => c.callIds) }),
  };
  const R = new Router({ cfg: { sipIp: IP, sipPort: 5299, advertiseIp: IP, cacheFile: path.join(TMP, 'router.json') }, client, log: rlog });
  await R.start();
  // the direct load report from B (X-Rec-Load) would show it empty: keep A first until the drain
  R.direct.set(402, { load: 50, limit: 50, at: Date.now() + 60000, seen: null });

  const sim = (mode) => {
    const p = spawn(process.execPath, [path.join(ROOT, 'test/siprec-sim/siprec-sim.js'), '--target', `${IP}:5299`, '--duration', String(DURATION),
      '--bt', mode, '--bt-user', `user-${mode}`, '--bt-turret', 'T-77', '--local-ip', IP], { stdio: ['ignore', 'pipe', 'pipe'] });
    const r = { out: '' };
    p.stdout.on('data', (d) => { r.out += d; });
    p.stderr.on('data', (d) => { r.out += d; });
    r.done = new Promise((res) => p.on('exit', (code) => { r.code = code; res(); }));
    return r;
  };
  const sep = sim('separated');
  const mix = sim('mixed');
  await sleep(5000);
  check(A.activeCalls() === 2 && B.activeCalls() === 0, 'setup: both turret calls are recorded on logger A', `A ${A.activeCalls()}, B ${B.activeCalls()}`);

  // drain A with "move calls"
  draining = true;
  R.direct.delete(402);
  sourcePresent = false;
  await R.refreshView();
  for (let i = 0; i < 50 && R.failover.evacuating.has(401); i++) await sleep(100);
  check(A.activeCalls() === 2 && B.activeCalls() === 0 && R.failover.stats.handedOver === 0,
    'drain: calls from a removed source stay on their original logger');
  sourcePresent = true;
  R.failover.tried.clear();
  const notes = [...R.failover.calls];
  R.failover.calls.clear();
  await R.refreshView();
  for (let i = 0; i < 50 && R.failover.evacuating.has(401); i++) await sleep(100);
  check(A.activeCalls() === 2 && B.activeCalls() === 0 && R.failover.stats.handedOver === 0,
    'drain: calls with no source notes stay on their original logger');
  for (const [id, call] of notes) R.failover.calls.set(id, call);
  R.failover.tried.clear();
  const t0 = Date.now();
  await R.refreshView();
  while (Date.now() - t0 < 15000 && (A.activeCalls() > 0 || B.activeCalls() < 2)) await sleep(200);
  const took = ((Date.now() - t0) / 1000).toFixed(1);
  check(A.activeCalls() === 0 && B.activeCalls() === 2, 'drain: both calls moved from A to B; A holds no calls', `after ${took} s: A ${A.activeCalls()}, B ${B.activeCalls()}`);
  check(R.failover.stats.handedOver === 2 && R.failover.stats.notHandedOver === 0, 'router: two planned moves, none failed', JSON.stringify(R.failover.stats));
  check(!events.some((e) => e[0] === 'error'), 'router: no errors', events.filter((e) => e[0] === 'error').map((e) => e[1]).join('; '));

  await Promise.all([sep.done, mix.done]);
  await sleep(1500);
  check(sep.code === 0 && mix.code === 0, 'turrets: both calls carried on to their own end without failing', `${sep.code}/${mix.code}${sep.code || mix.code ? `\n${(sep.out + mix.out).slice(-800)}` : ''}`);
  check(!/recorder sent BYE/.test(sep.out + mix.out), 'turrets: never sent a BYE by a recorder (the recording was not interrupted)');
  check(/recorder sent INVITE/.test(sep.out) && /recorder sent INVITE/.test(mix.out), 'turrets: each was re-INVITEd once to the new logger');

  await A.stop();
  await B.stop();
  const onA = sessionsIn(A.cfg.spoolDir);
  const onB = sessionsIn(B.cfg.spoolDir);
  for (const mode of ['separated', 'mixed']) {
    const a = onA.find((s) => s.siprec && s.siprec.mode === mode);
    const b = onB.find((s) => s.siprec && s.siprec.mode === mode);
    check(!!a && !!b, `${mode}: one part on A, one on B`);
    if (!a || !b) continue;
    check(a.endReason === 'moved' && a.movedTo && a.movedTo.logger === 402, `${mode}: A's part ends "moved" to B`, `${a.endReason} → ${a.movedTo && a.movedTo.logger}`);
    check(b.endReason === 'bye' && b.takeover && b.takeover.planned && b.takeover.fromLogger === 401, `${mode}: B's part continues A's (planned) and ends with the turret's BYE`, `${b.endReason}, ${JSON.stringify(b.takeover)}`);
    check(a.sipCallId === b.sipCallId, `${mode}: both parts share the Call-ID (linked as segments)`);
    check(b.siprec.ext && b.siprec.ext.group.fields.UserID === `user-${mode}` && b.identities[0].value === `user-${mode}`, `${mode}: B's part starts with what A knew (IPTrade user, turret)`);
    // no gap: every packet the turret sent arrived at A or B
    const sent = DURATION * 50;
    for (const label of b.streams.filter((x) => x.kind !== 'original').map((x) => x.label)) {
      const ra = ((a.streams.find((x) => x.label === label) || {}).stats || {}).received || 0;
      const rb = ((b.streams.find((x) => x.label === label) || {}).stats || {}).received || 0;
      check(ra + rb >= sent - 3 && ra > 100 && rb > 100, `${mode} stream ${label}: no audio lost across the move`, `A ${ra} + B ${rb} = ${ra + rb} of ~${sent}`);
    }
    if (mode === 'mixed') {
      const e = b.siprec.ext;
      check(e.sessions.length === 2 && e.sessions[1].stop, 'mixed: the second call (joined before or after the move) and its end are on B\'s part', `${e.sessions.length} sessions`);
    }
    check(b.siprec.ext.sessions.every((x) => x.stop), `${mode}: the turret's BYE stop times reached B`);
  }

  R.stop();
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(fails ? `\n${fails} failed` : '\nall passed');
  process.exit(fails ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(2); });
