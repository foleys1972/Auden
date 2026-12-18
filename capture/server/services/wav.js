'use strict';
/** Minimal WAV (RIFF PCM) helpers. */
const fs = require('fs');
const path = require('path');

/** Reads format and data-chunk position without loading the file. */
function info(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(4096);
    const n = fs.readSync(fd, head, 0, head.length, 0);
    if (n < 12 || head.toString('ascii', 0, 4) !== 'RIFF' || head.toString('ascii', 8, 12) !== 'WAVE') {
      throw new Error('not a RIFF/WAVE file');
    }
    let fmt = null;
    const fileSize = fs.fstatSync(fd).size;
    for (let off = 12; off + 8 <= n;) {
      const id = head.toString('ascii', off, off + 4);
      const size = head.readUInt32LE(off + 4);
      if (id === 'fmt ') {
        fmt = {
          format: head.readUInt16LE(off + 8),
          channels: head.readUInt16LE(off + 10),
          sampleRate: head.readUInt32LE(off + 12),
          bits: head.readUInt16LE(off + 22),
        };
      } else if (id === 'data') {
        if (!fmt) throw new Error('data chunk before fmt chunk');
        const dataOffset = off + 8;
        // header may be unpatched (size 0 / 0xFFFFFFFF) if the writer crashed: trust the file length
        const dataBytes = size === 0 || size === 0xFFFFFFFF || dataOffset + size > fileSize ? fileSize - dataOffset : size;
        const bytesPerSec = fmt.sampleRate * fmt.channels * (fmt.bits / 8);
        return { ...fmt, dataOffset, dataBytes, durationMs: Math.round((dataBytes / bytesPerSec) * 1000) };
      }
      off += 8 + size + (size & 1);
    }
    throw new Error('no data chunk in first 4 KB');
  } finally {
    fs.closeSync(fd);
  }
}

/** 44-byte PCM header. RIFF sizes are 32-bit: past 4 GiB they are clamped (readers treat that as "to end of file"). */
function header(dataBytes, sampleRate, channels, bits = 16) {
  const h = Buffer.alloc(44);
  const blockAlign = channels * (bits / 8);
  const U32 = 0xffffffff;
  h.write('RIFF', 0); h.writeUInt32LE(Math.min(36 + dataBytes, U32), 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(channels, 22);
  h.writeUInt32LE(sampleRate, 24); h.writeUInt32LE(sampleRate * blockAlign, 28);
  h.writeUInt16LE(blockAlign, 32); h.writeUInt16LE(bits, 34);
  h.write('data', 36); h.writeUInt32LE(Math.min(dataBytes, U32), 40);
  return h;
}

/**
 * Joins hour-files of the same stream (stream-1.wav + stream-1.002.wav) into one WAV, in order.
 * Single-part streams are returned unchanged. Used after ingest, once the logger has been told its hashes matched.
 * @param {Array<{label:string, path:string}>} streams
 * @param {string} dir  folder for joined files
 */
function joinParts(streams, dir) {
  const groups = new Map();
  for (const s of streams) {
    if (!groups.has(s.label)) groups.set(s.label, []);
    groups.get(s.label).push(s);
  }
  return [...groups.values()].map((parts) => {
    if (parts.length === 1) return parts[0];
    const out = path.join(dir, `joined-${parts[0].label}.wav`);
    concat(parts.map((p) => p.path), out);
    return { ...parts[0], path: out, sha256: null };
  });
}

/** Appends 16-bit PCM WAVs end-to-end into `out` without loading them. */
function concat(files, out) {
  if (!files.length) throw new Error('nothing to concatenate');
  if (files.length === 1) {
    if (files[0] !== out) fs.copyFileSync(files[0], out);
    return info(out);
  }
  const infos = files.map(info);
  const rate = infos[0].sampleRate;
  const channels = infos[0].channels;
  const bits = infos[0].bits;
  if (infos.some((i) => i.sampleRate !== rate || i.channels !== channels || i.bits !== bits || i.format !== 1)) {
    throw new Error('cannot concatenate streams with different formats');
  }
  const dataBytes = infos.reduce((n, i) => n + i.dataBytes, 0);
  const outFd = fs.openSync(out, 'w');
  const buf = Buffer.alloc(1024 * 1024);
  try {
    fs.writeSync(outFd, header(dataBytes, rate, channels, bits));
    for (let i = 0; i < files.length; i++) {
      const fd = fs.openSync(files[i], 'r');
      try {
        let left = infos[i].dataBytes;
        let pos = infos[i].dataOffset;
        while (left > 0) {
          const n = fs.readSync(fd, buf, 0, Math.min(buf.length, left), pos);
          if (!n) break;
          fs.writeSync(outFd, buf, 0, n);
          pos += n;
          left -= n;
        }
      } finally {
        fs.closeSync(fd);
      }
    }
  } finally {
    fs.closeSync(outFd);
  }
  return info(out);
}

/**
 * A waveform overview of a 16-bit PCM WAV, read once as a stream (never loaded whole): for each channel, the loudest
 * sample in each of up to `buckets` equal slices, scaled 0–255. Lets the browser draw the waveform and stream the
 * audio instead of downloading and decoding the whole file first.
 * @returns {Promise<{channels:number[][], durationMs:number, sampleRate:number}>}
 */
function peaks(file, buckets = 6000) {
  const i = info(file);
  if (i.format !== 1 || i.bits !== 16) return Promise.reject(new Error('peaks need 16-bit PCM'));
  const ch = i.channels;
  const block = ch * 2;
  const frames = Math.floor(i.dataBytes / block);
  const n = Math.max(1, Math.min(buckets, frames));
  const per = Math.max(1, Math.ceil(frames / n));
  const out = Array.from({ length: ch }, () => new Array(Math.ceil(frames / per) || 1).fill(0));
  return new Promise((resolve, reject) => {
    let frame = 0;
    let carry = null;
    const s = fs.createReadStream(file, { start: i.dataOffset, end: i.dataOffset + frames * block - 1, highWaterMark: 1 << 20 });
    s.on('data', (chunk) => {
      const buf = carry ? Buffer.concat([carry, chunk]) : chunk;
      const whole = buf.length - (buf.length % block);
      for (let off = 0; off < whole; off += block, frame++) {
        const b = Math.floor(frame / per);
        for (let c = 0; c < ch; c++) {
          const v = Math.abs(buf.readInt16LE(off + c * 2));
          if (v > out[c][b]) out[c][b] = v;
        }
      }
      carry = whole < buf.length ? buf.subarray(whole) : null;
    });
    s.on('error', reject);
    s.on('end', () => resolve({
      channels: out.map((a) => a.map((v) => Math.min(255, Math.round((v / 32768) * 255)))),
      durationMs: i.durationMs,
      sampleRate: i.sampleRate,
    }));
  });
}

module.exports = { info, header, concat, joinParts, peaks };
