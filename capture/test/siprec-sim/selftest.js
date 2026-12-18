#!/usr/bin/env node
'use strict';
/**
 * Self-test: runs siprec-sim against fake-srs on localhost and checks that what
 * was sent is what was received. No network or SBC needed.
 *
 *   node test/siprec-sim/selftest.js
 */
const path = require('path');
const assert = require('assert');
const { execFile } = require('child_process');
const g711 = require('./g711');
const { readPcap } = require('./audio-source');
const { FakeSrs } = require('./fake-srs');

const SIM = path.join(__dirname, 'siprec-sim.js');
const results = [];

async function check(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  ok    ${name}`);
  } catch (err) {
    results.push({ name, ok: false });
    console.log(`  FAIL  ${name}\n        ${err.message}`);
  }
}

function runSim(args) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [SIM, ...args, '--json', '--quiet'], { timeout: 60000 }, (err, stdout, stderr) => {
      try { resolve(JSON.parse(stdout)); } catch { reject(new Error(`sim produced no JSON (exit ${err && err.code}): ${stderr || stdout}`)); }
    });
  });
}

/** Runs a scenario and pairs each sim call summary with the fake-srs view of it. */
async function scenario(srs, args) {
  const ended = [];
  const onEnd = (s) => ended.push(s);
  srs.on('call-ended', onEnd);
  const sim = await runSim(['--target', `127.0.0.1:${srs.port}`, '--local-ip', '127.0.0.1', ...args]);
  await new Promise((r) => setTimeout(r, 500)); // fake-srs reports 200 ms after BYE
  srs.removeListener('call-ended', onEnd);
  return sim.perCall.map((c) => ({ sim: c, srs: ended.find((e) => e.callId === c.callId) }));
}

function verifyMedia(pairs, { lossTolerance }) {
  for (const { sim, srs } of pairs) {
    assert.ok(!sim.error, `call ${sim.index} error: ${sim.error}`);
    assert.ok(srs, `call ${sim.index}: recorder never saw the BYE`);
    for (const st of sim.streams) {
      const rx = srs.streams.find((s) => s.label === st.label);
      assert.ok(rx, `call ${sim.index} stream ${st.label}: not received`);
      // localhost UDP can drop the odd datagram when the machine is busy; allow that only where loss is expected anyway
      assert.ok(st.sent - rx.received >= 0 && st.sent - rx.received <= (lossTolerance ? 1 : 0), `call ${sim.index} stream ${st.label}: sent ${st.sent}, received ${rx.received}`);
      assert.ok(Math.abs(rx.lost - st.dropped) <= lossTolerance + (st.sent - rx.received),
        `call ${sim.index} stream ${st.label}: injected ${st.dropped} drops, recorder counted ${rx.lost} lost`);
    }
  }
}

async function main() {
  console.log('siprec-sim self-test\n');

  await check('G.711 A-law and µ-law decode→encode→decode is stable for all 256 codes', () => {
    for (const codec of ['pcma', 'pcmu']) {
      const all = Uint8Array.from({ length: 256 }, (_, i) => i);
      const pcm = g711.decode(all, codec);
      const again = g711.decode(g711.encode(pcm, codec), codec);
      assert.deepStrictEqual(Array.from(again), Array.from(pcm), codec);
    }
  });

  await check('reads speech from the repo test capture (test/scenarios/pcap/g711a.pcap)', () => {
    const samples = readPcap(path.join(__dirname, '..', 'scenarios', 'pcap', 'g711a.pcap'));
    assert.ok(samples.length > 8000, `only ${samples.length} samples`);
  });

  const srs = new FakeSrs({ ip: '127.0.0.1', port: 0 });
  await srs.start();
  console.log(`  (fake-srs on 127.0.0.1:${srs.port})`);

  let tcpPairs;
  await check('TCP: 3 concurrent calls with hold, refresh, 2% loss, 2% reordering', async () => {
    tcpPairs = await scenario(srs, ['--transport', 'tcp', '--calls', '3', '--rate', '10', '--duration', '7',
      '--hold-at', '2', '--hold-for', '1.5', '--refresh', '2.5', '--loss', '2', '--reorder', '2']);
    assert.strictEqual(tcpPairs.length, 3);
    verifyMedia(tcpPairs, { lossTolerance: 2 }); // drops at the very end of a stream can't be seen as gaps
  });

  await check('TCP: recorder saw the hold and refresh re-INVITEs', () => {
    for (const { sim, srs: r } of tcpPairs) {
      assert.strictEqual(r.holds, 1, `call ${sim.index}: recorder saw ${r.holds} hold re-INVITEs`);
      assert.strictEqual(r.reinvites, 2 + sim.refreshes, `call ${sim.index}: ${r.reinvites} re-INVITEs, expected hold+resume+${sim.refreshes} refreshes`);
    }
  });

  await check('TCP: reordered packets were detected by the recorder', () => {
    const ooo = tcpPairs.reduce((n, p) => n + p.srs.streams.reduce((m, s) => m + s.outOfOrder, 0), 0);
    assert.ok(ooo > 0, 'no out-of-order packets seen');
  });

  await check('metadata parsed by lib/payload-parser.js: trader = caller, counterparty = callee', () => {
    for (const { sim, srs: r } of tcpPairs) {
      assert.strictEqual(r.caller.aor, `sip:trader${sim.index}@desk.local`);
      assert.strictEqual(r.callee.aor, `sip:cpty${sim.index}@bank.example`);
      assert.strictEqual(r.caller.name, `Trader ${sim.index}`);
      assert.ok(r.recordingSessionId, 'no recording session id');
      assert.deepStrictEqual(r.warnings, []);
    }
  });

  await check('UDP: 1 clean call, every packet arrives', async () => {
    const pairs = await scenario(srs, ['--transport', 'udp', '--duration', '3', '--codec', 'pcmu', '--audio-a', 'tone:440', '--audio-b', 'tone:880']);
    verifyMedia(pairs, { lossTolerance: 0 });
    for (const s of pairs[0].srs.streams) {
      assert.strictEqual(s.lost, 0);
      assert.strictEqual(s.codec, 'pcmu');
    }
  });

  await srs.stop();
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => { console.error(err); process.exit(1); });
