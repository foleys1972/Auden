#!/usr/bin/env node
'use strict';
/**
 * Replay of a long (hoot) call archived as separate sides: the stereo playback copy is built a chunk at a time,
 * so memory stays flat and the console keeps answering while it is built.
 *   node test/processing/long-replay-test.js [--hours 6]
 * Needs about (hours × 0.35 GB) of free temporary disk space; everything is removed afterwards.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { monitorEventLoopDelay } = require('perf_hooks');
const wav = require('../../server/services/wav');
const recordings = require('../../server/services/recordings');

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? Number(process.argv[i + 1]) : d; };
const HOURS = arg('hours', 6);
const RATE = 8000;
let fails = 0;
const check = (ok, label, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? ` — ${extra}` : ''}`); if (!ok) fails++; };
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'siprec-long-replay-'));

// a side whose every sample can be predicted: sample n = (n * step + offset) mod 30000 - 15000
const sampleAt = (n, side) => ((n * (side ? 7 : 3) + (side ? 1234 : 0)) % 30000) - 15000;

function writeSide(file, frames, side) {
  const fd = fs.openSync(file, 'w');
  fs.writeSync(fd, wav.header(frames * 2, RATE, 1));
  const CH = RATE * 60;
  const buf = Buffer.alloc(CH * 2);
  for (let f0 = 0; f0 < frames; f0 += CH) {
    const n = Math.min(CH, frames - f0);
    for (let k = 0; k < n; k++) buf.writeInt16LE(sampleAt(f0 + k, side), k * 2);
    fs.writeSync(fd, buf, 0, n * 2);
  }
  fs.closeSync(fd);
}

(async () => {
  const frames = HOURS * 3600 * RATE;
  const shortFrames = frames - RATE * 90; // the remote side ends 90 s early: padded with silence
  const L = path.join(TMP, 'local.wav');
  const R = path.join(TMP, 'remote.wav');
  writeSide(L, frames, 0);
  writeSide(R, shortFrames, 1);
  const metas = [L, R].map((file) => ({ file, info: wav.info(file) }));
  const out = path.join(TMP, 'replay.wav');

  global.gc && global.gc();
  const before = process.memoryUsage().rss;
  let peak = before;
  const sampler = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 50);
  const lag = monitorEventLoopDelay({ resolution: 10 });
  lag.enable();
  const t0 = Date.now();
  await recordings._buildStereo(metas, out);
  const ms = Date.now() - t0;
  lag.disable();
  clearInterval(sampler);

  const i = wav.info(out);
  check(i.channels === 2 && i.sampleRate === RATE && i.dataBytes === frames * 4, `${HOURS} h call: stereo copy has every sample`, `${(i.dataBytes / 1073741824).toFixed(2)} GB in ${(ms / 1000).toFixed(1)} s`);
  const growth = (peak - before) / 1048576;
  check(growth < 64, 'memory stays flat while building', `${growth.toFixed(0)} MB above the start`);
  const p99 = lag.percentile(99) / 1e6;
  check(p99 < 100, 'the console keeps answering while it is built (event-loop delay p99)', `${p99.toFixed(0)} ms, max ${(lag.max / 1e6).toFixed(0)} ms`);

  // spot checks: left = local, right = remote, silence after the remote side ended
  const fd = fs.openSync(out, 'r');
  const b = Buffer.alloc(4);
  let ok = true;
  for (const n of [0, 1, RATE * 3600 + 17, Math.floor(frames / 2), shortFrames - 1, shortFrames, frames - 1]) {
    fs.readSync(fd, b, 0, 4, i.dataOffset + n * 4);
    const wantR = n < shortFrames ? sampleAt(n, 1) : 0;
    if (b.readInt16LE(0) !== sampleAt(n, 0) || b.readInt16LE(2) !== wantR) { ok = false; console.log(`  sample ${n}: got ${b.readInt16LE(0)}/${b.readInt16LE(2)}, want ${sampleAt(n, 0)}/${wantR}`); }
  }
  fs.closeSync(fd);
  check(ok, 'samples line up across the whole call; the shorter side is padded with silence');

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(fails ? `\n${fails} failed` : '\nall passed');
  process.exit(fails ? 1 : 0);
})().catch((err) => { console.error(err); fs.rmSync(TMP, { recursive: true, force: true }); process.exit(2); });
