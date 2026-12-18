#!/usr/bin/env node
'use strict';
/**
 * Long hoot/MRD calls (days), without waiting days:
 *   - the timeline anchor follows every packet, so the RTP timestamp can run on past 2^31 from the call start
 *   - packets keep their place over a timestamp wrap, a lost packet and reordering; Opus (fractional rate) does not drift
 *   - WAV sizes past 4 GiB are clamped instead of throwing
 *   - files over 2 GiB are hashed in chunks
 *   - a recorder restart recovers a > 2 GiB interrupted recording without truncating it, and a damaged folder
 *     does not stop recovery of the others
 *   - audio longer than the roll interval is split into hour-files that concatenate back to the original
 *
 *   node test/resilience/long-call-test.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { StreamWriter, wavHeader, hashFile, partPath } = require('../../recorder/lib/stream-writer');
const wav = require('../../server/services/wav');
const { Srs } = require('../../recorder/lib/srs');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'siprec-long-'));
const quiet = { info() {}, warn() {}, error() {}, debug() {}, child() { return quiet; } };
let fails = 0;
const check = (ok, label, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra !== '' ? ` — ${extra}` : ''}`); if (!ok) fails++; };
const rinfo = { address: '127.0.0.1', port: 40000 };

function rtp(pt, seq, ts, payload, ssrc = 0x1234) {
  const b = Buffer.alloc(12 + payload.length);
  b[0] = 0x80; b[1] = pt;
  b.writeUInt16BE(seq & 0xffff, 2); b.writeUInt32BE(ts >>> 0, 4); b.writeUInt32BE(ssrc, 8);
  payload.copy(b, 12);
  return b;
}

function timeline() {
  // G.711 µ-law across a 32-bit timestamp wrap, one packet lost, two swapped
  const file = path.join(TMP, 'stream-1.wav');
  const w = new StreamWriter({ file, sessionStart: Date.now() + 60000 }); // first packet lands at sample 0, no lead-in silence
  const frame = Buffer.alloc(160, 0x00); // µ-law 0x00 is a loud sample, so it is easy to tell from silence
  const ts0 = 0xffffffff - 160 * 5;
  const order = [0, 1, 2, 3, 4, 5, 7, 6, 8, 10, 11]; // 9 lost, 6/7 swapped
  for (const i of order) w.onPacket(rtp(0, 1000 + i, ts0 + i * 160, frame), rinfo);
  const r = w.close(); // flushes 10 and 11, which wait in the jitter buffer for the lost 9
  const last = order[order.length - 1];
  check(w.baseTs === ((ts0 + last * 160) >>> 0), 'the timeline anchor follows the latest packet', `baseTs ${w.baseTs}`);
  const pcm = fs.readFileSync(file).subarray(44);
  const at = (i) => pcm.readInt16LE(i * 160 * 2 + 2 * 80); // middle of packet i
  check(r.durationMs === 12 * 20, '12 packets of 20 ms across the wrap', `${r.durationMs} ms`);
  check(at(9) === 0 && at(8) !== 0 && at(10) !== 0, 'the lost packet is silence in its own place');
  check(at(6) !== 0 && at(7) !== 0, 'the swapped packets are both written');
  check(r.sha256 === crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'), 'the chunked hash matches a whole-file hash');
}

function opusDrift() {
  // fractional samples per timestamp unit (16 kHz WAV from a 48 kHz clock): rounding must not accumulate
  const w = new StreamWriter({ file: path.join(TMP, 'stream-opus.wav'), sessionStart: Date.now() });
  w.codec = { name: 'opus', perTs: 1 / 3, rate: 16000, deferred: true, samples: () => 0 }; // no audio: only the timeline moves
  w.baseTs = 0; w.baseSample = 0;
  let maxErr = 0;
  for (let i = 1; i <= 100000; i++) {
    const ts = i * 961; // 961 / 3 is not a whole number of samples
    const exact = ts / 3;
    w.written = Math.round(exact); // as if everything before had been written: no silence to fill
    w.place({ ts, payload: Buffer.alloc(0), codec: w.codec });
    maxErr = Math.max(maxErr, Math.abs(w.baseSample - exact));
  }
  w.written = 0;
  w.close();
  check(maxErr < 1e-3, 'no drift after 100k packets at a fractional rate', `max error ${maxErr.toFixed(6)} samples`);
}

function rolling() {
  const file = path.join(TMP, 'stream-roll.wav');
  const w = new StreamWriter({ file, sessionStart: Date.now() + 60000, rollMs: 80 }); // 80 ms per file = 4 packets of 20 ms
  const frame = Buffer.alloc(160, 0xff); // µ-law 0xff is silence; 0x00 in the timeline test is loud
  const loud = Buffer.alloc(160, 0x00);
  for (let i = 0; i < 10; i++) {
    w.onPacket(rtp(0, 1 + i, i * 160, i === 5 ? loud : frame), rinfo);
    w.maybeRoll();
  }
  const r = w.close();
  const names = r.parts.map((p) => path.basename(p.file));
  check(r.parts.length >= 2, 'a call longer than the roll interval is split', `${r.parts.length} files: ${names.join(', ')}`);
  check(names[0] === 'stream-roll.wav' && names[1] === 'stream-roll.002.wav', 'hour-files are named stream-*.wav then stream-*.002.wav', names.join(', '));
  check(r.parts.slice(0, -1).every((p) => p.durationMs === 80) && r.parts[r.parts.length - 1].durationMs > 0,
    'each sealed file holds one roll interval (the last holds the remainder)', r.parts.map((p) => `${p.durationMs}ms`).join(', '));
  const joined = path.join(TMP, 'stream-roll-joined.wav');
  wav.concat(r.parts.map((p) => p.file), joined);
  const pcm = fs.readFileSync(joined).subarray(44);
  check(r.durationMs === 10 * 20, 'the joined duration is the whole call', `${r.durationMs} ms`);
  check(pcm.length === 10 * 160 * 2, 'the joined PCM is 10 packets', `${pcm.length} bytes`);
  const at5 = pcm.readInt16LE(5 * 160 * 2 + 160); // middle of packet 5
  check(at5 !== 0, 'audio stays in its original place across the roll (no inserted silence)');
  check(partPath(file, 2) === path.join(TMP, 'stream-roll.002.wav'), 'partPath names the second hour-file');
}

function headerClamp() {
  let threw = null;
  let h;
  try { h = wavHeader(5 * 1024 ** 3, 8000); } catch (err) { threw = err.message; }
  check(!threw, 'a WAV header for 5 GiB of audio does not throw', threw || '');
  if (h) check(h.readUInt32LE(40) === 0xffffffff && h.readUInt32LE(4) === 0xffffffff, 'the data and RIFF sizes are clamped to 0xFFFFFFFF');
}

async function recovery() {
  const spoolDir = path.join(TMP, 'spool');
  const big = path.join(spoolDir, 'big');
  const broken = path.join(spoolDir, 'broken');
  fs.mkdirSync(big, { recursive: true });
  fs.mkdirSync(broken, { recursive: true });
  const meta = { startTime: new Date(Date.now() - 86400000).toISOString(), siprec: { streams: [] } };
  fs.writeFileSync(path.join(big, 'meta.json'), JSON.stringify(meta));
  fs.writeFileSync(path.join(broken, 'meta.json'), '{"startTime": "2026-'); // truncated by a power cut
  fs.writeFileSync(path.join(broken, 'stream-1.wav'), wavHeader(0));
  // a stream interrupted after ~2.2 GiB, with the stale header a crash leaves behind
  const wav = path.join(big, 'stream-1.wav');
  const size = 44 + 2 * Math.floor(1.1 * 1024 ** 3) + 1; // odd: the last half sample is dropped
  const fd = fs.openSync(wav, 'w');
  fs.writeSync(fd, wavHeader(0), 0, 44, 0);
  fs.ftruncateSync(fd, size);
  fs.closeSync(fd);

  const errors = [];
  const ctx = { cfg: { spoolDir, ffmpegPath: null }, log: { ...quiet, error: (o) => errors.push(o) } };
  ctx.recoverFolder = Srs.prototype.recoverFolder.bind(ctx);
  const t0 = Date.now();
  let threw = null;
  try { await Srs.prototype.recoverInterrupted.call(ctx); } catch (err) { threw = err.message; }
  check(!threw, 'recovery does not throw on a damaged folder', threw || '');
  check(errors.some((e) => e.session === 'broken'), 'the damaged folder is reported');
  check(!fs.existsSync(path.join(broken, 'session.json')), 'the damaged folder is left for an operator');
  const dataBytes = size - 44 - 1;
  check(fs.statSync(wav).size === 44 + dataBytes, 'the > 2 GiB WAV keeps its audio', `${(fs.statSync(wav).size / 1024 ** 3).toFixed(2)} GiB`);
  const head = Buffer.alloc(44);
  const rfd = fs.openSync(wav, 'r'); fs.readSync(rfd, head, 0, 44, 0); fs.closeSync(rfd);
  check(head.readUInt32LE(40) === dataBytes, 'its header is patched to the real size');
  const session = fs.existsSync(path.join(big, 'session.json')) ? JSON.parse(fs.readFileSync(path.join(big, 'session.json'), 'utf8')) : null;
  check(!!session && session.streams.length === 1 && /^[0-9a-f]{64}$/.test(session.streams[0].sha256), 'session.json is written with the stream hash',
    `${Math.round((Date.now() - t0) / 1000)} s`);
}

(async () => {
  try {
    timeline();
    opusDrift();
    rolling();
    headerClamp();
    await recovery();
  } catch (err) {
    console.log(`FAIL  unexpected error — ${err.stack}`);
    fails++;
  } finally {
    fs.rmSync(TMP, { recursive: true, force: true });
  }
  console.log(fails ? `\n${fails} check(s) failed` : '\nall checks passed');
  process.exit(fails ? 1 : 0);
})();
