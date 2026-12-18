'use strict';
/**
 * Combines a call's per-side streams (16-bit PCM mono WAVs from the logger) into one WAV for archiving.
 *   stereo  left = TX (local party, the trader), right = RX (the remote side; several remote streams are mixed)
 *   mono    every side mixed into one channel (smallest, but the sides can no longer be separated)
 * Streams are already time-aligned by the logger (each starts at the session start), so samples line up;
 * a shorter stream is padded with silence. Mixing clamps instead of halving, so levels stay as recorded.
 * Works in 10-second chunks, so long calls don't need much memory.
 */
const fs = require('fs');
const wav = require('./wav');

const clamp = (v) => (v > 32767 ? 32767 : v < -32768 ? -32768 : v);

/**
 * @param {Array<{path:string, role:string, label:string}>} streams  audio streams, mono 16-bit, same sample rate
 * @param {'stereo'|'mono'} mode
 * @param {string} out  file to write
 * @returns {{path:string, channels:number, sampleRate:number, durationMs:number, left:string[], right:string[]}}
 */
function combine(streams, mode, out) {
  if (!streams.length) throw new Error('nothing to combine');
  const src = streams.map((s) => ({ ...s, info: wav.info(s.path) }));
  for (const s of src) {
    if (s.info.bits !== 16 || s.info.channels !== 1 || s.info.format !== 1) throw new Error(`stream ${s.label} is not 16-bit mono PCM`);
  }
  const rate = src[0].info.sampleRate;
  if (src.some((s) => s.info.sampleRate !== rate)) throw new Error('streams have different sample rates');
  const local = src.find((s) => s.role === 'local') || src[0];
  const left = mode === 'stereo' ? [local] : src;
  const right = mode === 'stereo' ? src.filter((s) => s !== local) : [];
  const frames = Math.max(...src.map((s) => s.info.dataBytes >> 1));
  const channels = mode === 'stereo' ? 2 : 1;

  const fds = src.map((s) => fs.openSync(s.path, 'r'));
  const outFd = fs.openSync(out, 'w');
  try {
    fs.writeSync(outFd, wav.header(frames * 2 * channels, rate, channels));
    const CHUNK = rate * 10;
    const bufs = src.map(() => Buffer.alloc(CHUNK * 2));
    const outBuf = Buffer.alloc(CHUNK * 2 * channels);
    for (let f0 = 0; f0 < frames; f0 += CHUNK) {
      const n = Math.min(CHUNK, frames - f0);
      const got = src.map((s, i) => {
        const avail = Math.max(0, Math.min(n, (s.info.dataBytes >> 1) - f0));
        if (avail > 0) fs.readSync(fds[i], bufs[i], 0, avail * 2, s.info.dataOffset + f0 * 2);
        return avail;
      });
      const sample = (s, k) => { const i = src.indexOf(s); return k < got[i] ? bufs[i].readInt16LE(k * 2) : 0; };
      const mix = (list, k) => { let v = 0; for (const s of list) v += sample(s, k); return clamp(v); };
      for (let k = 0; k < n; k++) {
        if (channels === 2) {
          outBuf.writeInt16LE(mix(left, k), k * 4);
          outBuf.writeInt16LE(right.length ? mix(right, k) : 0, k * 4 + 2);
        } else {
          outBuf.writeInt16LE(mix(left, k), k * 2);
        }
      }
      fs.writeSync(outFd, outBuf, 0, n * 2 * channels);
    }
  } finally {
    fds.forEach((fd) => fs.closeSync(fd));
    fs.closeSync(outFd);
  }
  return {
    path: out, channels, sampleRate: rate, durationMs: Math.round((frames / rate) * 1000),
    left: left.map((s) => s.label), right: right.map((s) => s.label),
  };
}

module.exports = { combine };
