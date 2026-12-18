#!/usr/bin/env node
'use strict';
/**
 * Long calls cut into recordings of a set length (open speaker lines), in one process with no console. A logger
 * set to cut speaker calls every 9 s (minutes: 0.15) records three simulated BT turret calls at once:
 *   - a 30 s call on loudspeaker 1 (DeviceID 10): four recordings (9 + 9 + 9 + 3 s), chained part 1 → 4, the same
 *     Call-ID, no audio lost at the cuts, and the turret never notices (no BYE, no re-INVITE)
 *   - a 30 s handset call: not a speaker call, so one recording
 *   - and, with the scope set to every call, the handset call is cut as well
 *
 *   node test/resilience/split-long-call-test.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { Srs } = require('../../recorder/lib/srs');

const ROOT = path.join(__dirname, '..', '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'siprec-split-'));
const IP = '127.0.0.1';
const quiet = { info() {}, warn() {}, error() {}, debug() {}, child() { return quiet; } };
let fails = 0;
const check = (ok, label, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra !== '' ? ` — ${extra}` : ''}`); if (!ok) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DURATION = 30;

function logger(name, port, rtp, scope) {
  return new Srs({
    cfg: { sipIp: IP, sipPort: port, tcp: true, udp: false, advertiseIp: IP, rtpIp: IP, rtpPortMin: rtp, rtpPortMax: rtp + 39,
      allowedSbcAddresses: [IP], maxSessions: 20, spoolDir: path.join(TMP, name), rtpTimeoutSec: 30, maxCallSec: 0, recorderId: 1,
      split: { minutes: 0.15, scope, align: false }, splitMinPartMs: 2000 },
    log: quiet,
  });
}
const sim = (port, user, extra) => {
  const p = spawn(process.execPath, [path.join(ROOT, 'test/siprec-sim/siprec-sim.js'), '--target', `${IP}:${port}`, '--duration', String(DURATION),
    '--bt', 'separated', '--bt-user', user, '--bt-turret', 'T-9', '--local-ip', IP, ...extra], { stdio: ['ignore', 'pipe', 'pipe'] });
  const r = { out: '' };
  p.stdout.on('data', (d) => { r.out += d; });
  p.stderr.on('data', (d) => { r.out += d; });
  r.done = new Promise((res) => p.on('exit', (code) => { r.code = code; res(); }));
  return r;
};
const sessionsIn = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).map((d) => path.join(dir, d)).filter((d) => fs.existsSync(path.join(d, 'session.json')))
  .map((d) => JSON.parse(fs.readFileSync(path.join(d, 'session.json'), 'utf8'))) : []);

(async () => {
  const S = logger('speaker', 5307, 49000, 'speaker');
  const A = logger('all', 5308, 49060, 'all');
  await S.start();
  await A.start();
  const speaker = sim(5307, 'speaker-user', ['--bt-device', '10']);
  const handset = sim(5307, 'handset-user', []);
  const anyCall = sim(5308, 'any-user', []);
  await Promise.all([speaker.done, handset.done, anyCall.done]);
  await sleep(2000);
  await S.stop();
  await A.stop();
  const out = speaker.out + handset.out + anyCall.out;
  check(speaker.code === 0 && handset.code === 0 && anyCall.code === 0, 'turrets: all three calls ran to their own end', `${speaker.code}/${handset.code}/${anyCall.code}`);
  check(!/recorder sent BYE|recorder sent INVITE/.test(out), 'turrets: never sent a BYE or re-INVITE (the cuts are invisible to them)');

  const onS = sessionsIn(S.cfg.spoolDir);
  const sp = onS.filter((x) => x.siprec.ext.group.fields.UserID === 'speaker-user').sort((a, b) => a.startTime.localeCompare(b.startTime));
  const hs = onS.filter((x) => x.siprec.ext.group.fields.UserID === 'handset-user');
  check(sp.length === 4, 'speaker call: cut into four recordings (9 + 9 + 9 + 3 s)', `${sp.length} recordings, ${sp.map((x) => Math.round((new Date(x.endTime) - new Date(x.startTime)) / 1000)).join(' + ')} s`);
  check(sp.map((x) => x.endReason).join() === 'split,split,split,bye', 'speaker call: the first three end "split", the last with the turret\'s BYE', sp.map((x) => x.endReason).join());
  check(sp.every((x, i) => x.split && x.split.index === i + 1) && sp.every((x, i) => i === 0 || x.split.prev === sp[i - 1].sessionKey)
    && sp.every((x, i) => i === sp.length - 1 || x.split.next === sp[i + 1].sessionKey), 'speaker call: parts numbered 1–4, each naming the one before and after it');
  check(new Set(sp.map((x) => x.sipCallId)).size === 1, 'speaker call: every part has the call\'s Call-ID');
  check(sp.every((x, i) => i === 0 || Math.abs(new Date(x.startTime) - new Date(sp[i - 1].endTime)) <= 1), 'speaker call: each part starts where the one before ended (no gap)');
  for (const label of ['1', '2']) {
    const got = sp.map((x) => ((x.streams.find((s) => s.label === label) || {}).stats || {}).received || 0);
    const sum = got.reduce((a, b) => a + b, 0);
    check(sum >= DURATION * 50 - 3, `speaker call stream ${label}: no audio lost across the cuts`, `${got.join(' + ')} = ${sum} of ~${DURATION * 50}`);
  }
  const lens = sp.slice(0, 3).map((x) => x.streams.find((s) => s.label === '1').durationMs);
  check(lens.every((ms) => Math.abs(ms - 9000) <= 1100), 'speaker call: each full part holds about 9 s of audio', lens.join(', '));
  check(sp.every((x) => x.identities[0] && x.identities[0].value === 'speaker-user' && x.siprec.ext.sessions[0].fields.DeviceID === '10'), 'speaker call: every part keeps the turret user and the BT fields');
  check(hs.length === 1 && hs[0].endReason === 'bye' && !hs[0].split, 'handset call: not a speaker call, so not cut (scope "speaker")');
  const onA = sessionsIn(A.cfg.spoolDir);
  check(onA.length === 4 && onA.filter((x) => x.endReason === 'split').length === 3, 'scope "every call": the handset call is cut as well', `${onA.length} recordings`);

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(fails ? `\n${fails} failed` : '\nall passed');
  process.exit(fails ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(2); });
