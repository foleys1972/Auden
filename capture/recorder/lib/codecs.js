'use strict';
/**
 * The audio codecs a logger accepts, and the deferred decoding of the ones that are not G.711.
 *
 *   PCMU / PCMA (G.711)   8 kHz; decoded per packet as it arrives
 *   G722                  16 kHz wideband (its RTP clock is 8 kHz: 2 samples per timestamp unit); decoded at the end
 *   G729                  8 kHz, 10-byte frames, Annex B (silence suppression) declined; decoded at the end
 *   Opus                  dynamic payload type, RTP clock 48 kHz; recorded as 16 kHz wideband; decoded at the end
 *                         (its variable-size packets are put in an Ogg Opus file for ffmpeg)
 *
 * G.722 and G.729 are decoded with ffmpeg when the stream closes: during the call the WAV holds silence at the
 * right positions (so its timeline and length are right, and a crash still leaves a usable file), while the
 * encoded frames are kept beside it (<wav>.raw, positions and packet sizes in <wav>.idx, the codec's name in
 * <wav>.codec). At the end the decoded audio is written into place. A logger that crashed decodes them when it
 * starts again.
 *
 * The encoded audio is kept as it arrived and archived with the recording (the WAV is ffmpeg's decoding of it):
 *   original-<stream>[-<part>].g722 / .g729   the frames, one after another (ffmpeg -f g722 / -f g729 plays them)
 *   original-<stream>[-<part>].opus           the packets in an Ogg Opus file
 *   original-<stream>[-<part>]-index.bin      8 bytes per packet, little-endian: its sample position in the WAV
 *                                             (uint32), its samples (uint16), its size in bytes (uint16)
 * Packets are in the order they were placed; where none arrived the WAV holds silence and the index has no entry.
 */
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const contention = require('../../common/contention');

const path = require('path');
const { spawn } = require('child_process');
const g711 = require('./g711');

/**
 * Samples (at 48 kHz) in one Opus packet, from its TOC byte (RFC 6716 §3.1): frame length by configuration,
 * number of frames by the count code. 0 for a packet that cannot be read.
 */
function opusSamples48(p) {
  if (!p || !p.length) return 0;
  const config = p[0] >> 3;
  const tenths = config < 12 ? [100, 200, 400, 600][config & 3] : config < 16 ? [100, 200][config & 1] : [25, 50, 100, 200][config & 3];
  const code = p[0] & 3;
  const frames = code === 0 ? 1 : code < 3 ? 2 : (p.length > 1 ? p[1] & 0x3f : 0);
  return (frames * tenths * 48) / 10;
}

const CODECS = {
  pcmu: { name: 'pcmu', pt: 0, rtpmap: 'PCMU/8000', clock: 8000, rate: 8000, perTs: 1, deferred: false, samples: (p) => p.length },
  pcma: { name: 'pcma', pt: 8, rtpmap: 'PCMA/8000', clock: 8000, rate: 8000, perTs: 1, deferred: false, samples: (p) => p.length },
  g722: { name: 'g722', pt: 9, rtpmap: 'G722/8000', clock: 8000, rate: 16000, perTs: 2, deferred: true, ffmpeg: ['-f', 'g722'], samples: (p) => p.length * 2 },
  g729: { name: 'g729', pt: 18, rtpmap: 'G729/8000', fmtp: 'annexb=no', clock: 8000, rate: 8000, perTs: 1, deferred: true, ffmpeg: ['-f', 'g729'], samples: (p) => Math.floor(p.length / 10) * 80 },
  // dynamic payload type: 111 is what this logger offers itself (CUCM delayed offer); a sender's own number is used otherwise
  opus: { name: 'opus', pt: null, offerPt: 111, rtpmap: 'opus/48000/2', clock: 48000, rate: 16000, perTs: 1 / 3, deferred: true, ogg: true, samples: (p) => opusSamples48(p) / 3 },
};
const BY_PT = Object.fromEntries(Object.values(CODECS).filter((c) => c.pt !== null).map((c) => [c.pt, c]));
const SUPPORTED_PTS = Object.keys(BY_PT).map(Number);

/** The first codec in the offer's own order that the logger supports (the sender's preference wins). */
function choose(media) {
  const order = String(media.payloads || '').split(/\s+/).map(Number).filter((n) => !Number.isNaN(n));
  const byPt = new Map((media.rtp || []).map((r) => [r.payload, r]));
  for (const pt of order) {
    const r = byPt.get(pt);
    // a static payload type may come without an rtpmap line; a dynamic one is known by its rtpmap name
    const name = r ? String(r.codec).toLowerCase() : (BY_PT[pt] ? BY_PT[pt].name : null);
    const c = name ? CODECS[name] : null;
    if (c && (!r || Number(r.rate) === c.clock)) return { ...c, pt };
  }
  return null;
}

/** Decodes a G.711 payload to PCM (16-bit). */
const decodeG711 = (payload, name) => g711.decode(payload, name);

let ffmpegFound = null;
/** ffmpeg: SIPREC_FFMPEG, next to the program (the node app ships it), the install folder, then PATH. */
function ffmpegPath(configured) {
  if (configured) return configured;
  if (ffmpegFound) return ffmpegFound;
  const exe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const candidates = [process.env.SIPREC_FFMPEG, path.join(path.dirname(process.execPath), exe), path.join(__dirname, '..', '..', exe)].filter(Boolean);
  ffmpegFound = candidates.find((c) => fs.existsSync(c)) || exe;
  return ffmpegFound;
}

/**
 * Decodes (G.722 / G.729 / Opus) are background work: capturing calls comes first. Below normal priority, one
 * thread each, and paced by how busy the server is (common/contention): while it is busy one at a time, each
 * waiting (backing off) for room; when it is quiet up to half the cores, so a backlog clears quickly.
 * Their sessions are uploaded as they finish.
 */
const DECODE_PARALLEL = Math.max(1, Math.min(8, Math.floor(os.cpus().length / 2))); // at most, on a quiet server
const parallelNow = () => (contention.busy() ? 1 : DECODE_PARALLEL);
let decoding = 0;
const decodeQueue = [];
function pump() {
  while (decodeQueue.length && decoding < parallelNow()) { decoding++; decodeQueue.shift()(); }
}
setInterval(pump, 1000).unref(); // the server went quiet: start more
function slot() {
  return new Promise((resolve) => { decodeQueue.push(resolve); pump(); });
}
function release() {
  decoding--;
  pump();
}
/** How many decodes are running and waiting (for the logger's heartbeat). */
const decodeLoad = () => ({ running: decoding, waiting: decodeQueue.length, parallel: parallelNow(), max: DECODE_PARALLEL });

function run(bin, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, { windowsHide: true });
    try { os.setPriority(p.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* not allowed: normal priority */ }
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', (e) => reject(new Error(`ffmpeg could not be started (${bin}): ${e.message}`)));
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg failed: ${err.trim().split('\n').pop() || code}`))));
  });
}

// ---- Ogg Opus (RFC 7845), so ffmpeg can decode a stream of variable-size Opus packets
const CRC = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) { let r = i << 24; for (let k = 0; k < 8; k++) r = r & 0x80000000 ? ((r << 1) ^ 0x04c11db7) >>> 0 : (r << 1) >>> 0; t[i] = r >>> 0; }
  return t;
})();
function oggPage(packet, granule, seq, flags) {
  const lacing = [];
  for (let n = packet.length; ; n -= 255) { lacing.push(Math.min(n, 255)); if (n < 255) break; }
  const h = Buffer.alloc(27 + lacing.length);
  h.write('OggS', 0, 'ascii');
  h[5] = flags;
  h.writeBigUInt64LE(BigInt(granule), 6);
  h.writeUInt32LE(0x5349505a, 14); // stream serial
  h.writeUInt32LE(seq, 18);
  h[26] = lacing.length;
  lacing.forEach((v, i) => { h[27 + i] = v; });
  const page = Buffer.concat([h, packet]);
  let crc = 0;
  for (const b of page) crc = ((crc << 8) ^ CRC[((crc >>> 24) ^ b) & 0xff]) >>> 0;
  page.writeUInt32LE(crc, 22);
  return page;
}
/** Ogg Opus file holding the packets, one per page. Mono, no pre-skip: the decoded audio lines up with the packets. */
function oggOpus(packets) {
  const head = Buffer.alloc(19);
  head.write('OpusHead', 0, 'ascii');
  head[8] = 1; head[9] = 1; // version, channels (a stereo stream is mixed down by the decoder)
  head.writeUInt16LE(0, 10); head.writeUInt32LE(48000, 12); head.writeInt16LE(0, 16); head[18] = 0;
  const vendor = Buffer.from('siprec');
  const tags = Buffer.alloc(8 + 4 + vendor.length + 4);
  tags.write('OpusTags', 0, 'ascii'); tags.writeUInt32LE(vendor.length, 8); vendor.copy(tags, 12); tags.writeUInt32LE(0, 12 + vendor.length);
  const pages = [oggPage(head, 0, 0, 2), oggPage(tags, 0, 1, 0)];
  let granule = 0;
  packets.forEach((p, i) => { granule += opusSamples48(p); pages.push(oggPage(p, granule, i + 2, i === packets.length - 1 ? 4 : 0)); });
  return Buffer.concat(pages);
}

/** The name an original file is listed under: original-1-002.g729 → 1-002-g729, original-1-002-index.bin → 1-002-index. */
const originalLabel = (file) => path.basename(file).replace(/^original-/, '').replace(/\.bin$/, '').replace('.', '-');
const ORIGINAL_RE = /^original-[A-Za-z0-9_-]{1,60}\.[A-Za-z0-9]{1,8}$/;

/** The original files of one WAV (stream-1.002.wav → original-1-002.*). */
function originalNames(wavFile, c) {
  const dir = path.dirname(wavFile);
  const base = path.basename(wavFile).replace(/^stream-/, '').replace(/\.wav$/, '').replace(/\./g, '-');
  return {
    frames: path.join(dir, `original-${base}.${c.ogg ? 'opus' : c.name}`),
    packets: path.join(dir, `original-${base}-packets.bin`), // Opus packets that could not be put in an Ogg file
    index: path.join(dir, `original-${base}-index.bin`),
  };
}

/**
 * Writes the decoded audio of a deferred stream into its WAV (over the silence placeholders) and keeps the encoded
 * audio beside it as original-* files, whether or not it could be decoded.
 * @returns {Promise<{packets:number, samples:number, originals:string[]}>} originals: file names kept
 *   (a failure carries them too, as err.originals)
 */
async function decodeInto(wavFile, codecName, ffmpeg) {
  const raw = `${wavFile}.raw`;
  const idx = `${wavFile}.idx`;
  const named = `${wavFile}.codec`;
  const ogg = `${wavFile}.ogg`;
  // all file work here is asynchronous: hundreds of streams are decoded while the logger records live calls
  codecName = (await fsp.readFile(named, 'utf8').catch(() => '')).trim() || codecName;
  const c = CODECS[codecName];
  const index = c && c.deferred ? await fsp.readFile(idx).catch(() => null) : null;
  const rawSize = index ? await fsp.stat(raw).then((st) => st.size, () => -1) : -1;
  if (!index || rawSize < 0) return { packets: 0, samples: 0, originals: [] };
  const entries = Math.floor(index.length / 8);
  const pcmFile = `${wavFile}.pcm`;
  let failure = null;
  if (entries && rawSize) {
    await slot();
    try {
      await contention.waitForRoom(); // capture first: wait while the server is busy
      let input = raw;
      let fmt = c.ffmpeg || [];
      if (c.ogg) {
        // split the packets by their sizes (in the index) and wrap them in Ogg
        const data = await fsp.readFile(raw);
        const packets = [];
        let o = 0;
        for (let i = 0; i < entries && o < data.length; i++) { const len = index.readUInt16LE(i * 8 + 6); packets.push(data.subarray(o, o + len)); o += len; }
        input = ogg;
        await new Promise((r) => setImmediate(r));
        await fsp.writeFile(input, oggOpus(packets));
        fmt = [];
      }
      await run(ffmpegPath(ffmpeg), ['-nostdin', '-y', '-loglevel', 'error', '-threads', '1', ...fmt, '-i', input, '-f', 's16le', '-ac', '1', '-ar', String(c.rate), pcmFile]);
    } catch (err) {
      failure = err; // the encoded audio is still kept below
    } finally {
      release();
    }
  }
  let written = 0;
  const pcm = failure ? null : await fsp.readFile(pcmFile).catch(() => null);
  if (pcm) {
    const fh = await fsp.open(wavFile, 'r+');
    try {
      // packets that follow each other in the WAV go in one write (usually the whole stream)
      let pos = 0;
      let run = null; // { at, from, n } in samples
      const put = async () => { if (run) await fh.write(pcm, run.from * 2, run.n * 2, 44 + run.at * 2); run = null; };
      for (let i = 0; i < entries; i++) {
        const at = index.readUInt32LE(i * 8);
        const n = index.readUInt16LE(i * 8 + 4);
        const take = Math.min(n, (pcm.length >> 1) - pos);
        if (take <= 0) break;
        if (run && run.at + run.n === at && run.from + run.n === pos) run.n += take;
        else { await put(); run = { at, from: pos, n: take }; }
        pos += n;
        written += take;
      }
      await put();
    } finally {
      await fh.close();
    }
  }
  // what arrived is kept (renamed, not copied): the WAV above is only a decoding of it
  const originals = [];
  if (entries && rawSize) {
    const names = originalNames(wavFile, c);
    const keep = async (from, to) => { if (await fsp.rename(from, to).then(() => true, () => false)) originals.push(path.basename(to)); };
    if (!c.ogg) await keep(raw, names.frames);
    else if (await fsp.stat(ogg).then((st) => st.size > 0, () => false)) await keep(ogg, names.frames);
    else await keep(raw, names.packets);
    await keep(idx, names.index);
  }
  await Promise.all([raw, idx, pcmFile, named, ogg].map((f) => fsp.rm(f, { force: true })));
  if (failure) { failure.originals = originals; throw failure; }
  return { packets: entries, samples: written, originals };
}

module.exports = { CODECS, BY_PT, SUPPORTED_PTS, choose, decodeG711, decodeInto, originalLabel, ORIGINAL_RE, ffmpegPath, opusSamples48, oggOpus, decodeLoad, DECODE_PARALLEL };
