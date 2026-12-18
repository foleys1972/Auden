#!/usr/bin/env node
'use strict';
/**
 * The waveform overview served with streaming replay (server/services/wav.js peaks):
 * a stereo WAV with known loud spots in each channel, read in chunks that split frames, gives the right peaks.
 *   node test/archive/wav-peaks-test.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const wav = require('../../server/services/wav');

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'peaks-'));
  try {
    const rate = 8000;
    const frames = rate * 3 + 1; // odd length: the last bucket is short, and 1 MB reads end mid-frame
    const pcm = Buffer.alloc(frames * 4);
    pcm.writeInt16LE(16384, 0); // left, first frame: half scale
    pcm.writeInt16LE(-32768, (frames - 1) * 4 + 2); // right, last frame: full scale (negative)
    const file = path.join(dir, 'a.wav');
    fs.writeFileSync(file, Buffer.concat([wav.header(pcm.length, rate, 2), pcm]));

    const p = await wav.peaks(file, 300);
    assert.strictEqual(p.channels.length, 2);
    assert.strictEqual(p.sampleRate, rate);
    assert.strictEqual(p.durationMs, 3000);
    assert.ok(p.channels[0].length <= 300 && p.channels[0].length >= 250, `bucket count ${p.channels[0].length}`);
    assert.strictEqual(p.channels[0][0], 128, 'left first bucket is half scale');
    assert.strictEqual(p.channels[1].at(-1), 255, 'right last bucket is full scale');
    assert.strictEqual(p.channels[0].slice(1).reduce((a, b) => a + b, 0), 0, 'left is silent after the first bucket');
    assert.strictEqual(p.channels[1].slice(0, -1).reduce((a, b) => a + b, 0), 0, 'right is silent before the last bucket');

    // a file larger than one read (1 MB), so frames straddle chunk boundaries
    const big = Buffer.alloc(300001 * 4);
    for (let f = 0; f < 300001; f += 997) big.writeInt16LE(1000, f * 4 + 2);
    const bigFile = path.join(dir, 'b.wav');
    fs.writeFileSync(bigFile, Buffer.concat([wav.header(big.length, rate, 2), big]));
    const q = await wav.peaks(bigFile, 100);
    assert.ok(q.channels[1].every((v) => v === 8), 'every right bucket sees its 1000-level sample');
    assert.ok(q.channels[0].every((v) => v === 0), 'left stays silent (no channel mix-up across chunks)');

    // mono works too
    const mono = path.join(dir, 'm.wav');
    fs.writeFileSync(mono, Buffer.concat([wav.header(8000 * 2, rate, 1), Buffer.alloc(8000 * 2, 0x7f)]));
    assert.strictEqual((await wav.peaks(mono)).channels.length, 1);

    console.log('ok - wav peaks');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
})().catch((err) => { console.error('not ok -', err.message); process.exit(1); });
