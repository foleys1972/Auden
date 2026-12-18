'use strict';
/**
 * Receives one recorded stream (RTP) and writes it to a WAV file (16-bit PCM, mono), time-aligned to the session
 * start:
 *  - reorders late packets with a short jitter buffer;
 *  - fills lost packets, holds (a=inactive) and silence gaps from the RTP timestamp;
 *  - patches the WAV header every 10 s so a crash loses at most a few seconds;
 *  - rolls a new WAV every 60 min so a hoot/MRD call never hits the 4 GiB RIFF limit and uploads stay small.
 * Codecs (lib/codecs.js): G.711 is decoded as it arrives (8 kHz WAV). G.722 (16 kHz WAV) and G.729 are decoded with
 * ffmpeg when the stream closes: until then the WAV holds silence where their audio goes, and the encoded frames are
 * kept beside it. The stream's codec is fixed by its first audio packet.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { performance } = require('perf_hooks');
const codecs = require('./codecs');

/**
 * Milliseconds since the epoch that never jump: the wall clock as it was when the logger started, moved on by the
 * monotonic clock. Every interval in a recording is measured with it, so a clock correction during a call (an NTP
 * step) is not mistaken for a hold or a gap and cannot move audio along the timeline.
 */
const MONO_ORIGIN = Date.now() - performance.now();
const mono = () => MONO_ORIGIN + performance.now();
/** A wall-clock time (Date.now() based, as callers give it) on the monotonic clock. */
const toMono = (wallMs) => wallMs + (mono() - Date.now());

/**
 * One timer for every open stream (each used to have two of its own: 20,000 timer calls a second at 500 calls).
 * It runs only while a stream is open.
 */
const open = new Set();
let ticker = null;
function watch(w) {
  open.add(w);
  if (!ticker) ticker = setInterval(() => { for (const x of open) x.tick(); }, 50);
}
function unwatch(w) {
  open.delete(w);
  if (!open.size && ticker) { clearInterval(ticker); ticker = null; }
}

const JITTER_MS = 200;           // how long to wait for a missing packet before declaring it lost
const HEADER_EVERY_MS = 10000;
const FLUSH_MS = 500;            // audio goes to disk in half-second batches (a crash loses at most this much)
const ROLL_MS = 60 * 60 * 1000;   // new WAV every hour (spec: bound crash loss and the 4 GiB RIFF limit)
const MAX_GAP_SECONDS = 3600 * 4; // a "gap" longer than 4 h is a timestamp jump, not real time
const CLOCK_SLACK_SEC = 1;        // RTP clock vs arrival: more than this is hold / a timestamp reset, not jitter
const GAP_MIN_MS = 100;           // shorter stretches of filled silence are not listed one by one
const GAP_MAX = 500;              // gaps listed per stream; further ones are only counted (stats.gapsOmitted)

/** stream-1.wav, then stream-1.002.wav, stream-1.003.wav, … */
function partPath(file, n) {
  if (n <= 1) return file;
  const i = file.lastIndexOf('.');
  return `${i < 0 ? file : file.slice(0, i)}.${String(n).padStart(3, '0')}${i < 0 ? '' : file.slice(i)}`;
}

const U32_MAX = 0xffffffff;

/** RIFF sizes are 32-bit: past 4 GiB (about 74 h at 8 kHz) they are clamped, which readers treat as "to end of file". */
function wavHeader(dataBytes, rate = 8000) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(Math.min(36 + dataBytes, U32_MAX), 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(Math.min(dataBytes, U32_MAX), 40);
  return h;
}

/**
 * A file created and appended to off the logger's main thread, appends kept in order. Opus / G.722 / G.729 streams
 * keep their encoded frames in two of these: creating 1,500 files at once with openSync froze the logger for 8.8 s
 * at 250 Opus calls (09 Nov 11:00; antivirus inspects every new file).
 */
class AsyncAppend {
  constructor(file, log) {
    this.file = file;
    this.fd = null;
    this.chain = new Promise((resolve) => fs.open(file, 'w', (err, fd) => {
      if (err) log(`creating ${file} failed: ${err.message}`); else this.fd = fd;
      resolve();
    }));
  }

  append(buf) {
    this.chain = this.chain.then(() => (this.fd === null ? undefined : new Promise((resolve) => fs.write(this.fd, buf, () => resolve()))));
  }

  /** @returns {Promise<void>} once everything is on disk and the file is closed */
  close() {
    this.chain = this.chain.then(() => (this.fd === null ? undefined : new Promise((resolve) => fs.close(this.fd, () => { this.fd = null; resolve(); }))));
    return this.chain;
  }
}

/** SHA-256 of a file, read as a stream: does not hold up the logger while hundreds of calls end together. */
function hashFileAsync(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(file, { highWaterMark: 1024 * 1024 }).on('data', (d) => hash.update(d)).on('error', reject).on('end', () => resolve(hash.digest('hex')));
  });
}

/** SHA-256 of a file read in chunks: hoot/MRD recordings can exceed the 2 GiB limit of readFileSync. */
function hashFile(file) {
  const hash = crypto.createHash('sha256');
  const buf = Buffer.allocUnsafe(1024 * 1024);
  const fd = fs.openSync(file, 'r');
  try {
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

class StreamWriter {
  /**
   * @param {object} o
   * @param {string} o.file  output WAV path
   * @param {number} o.sessionStart  ms epoch when the session was answered
   * @param {number} [o.rollMs]  start a new WAV after this much audio; 0 disables. Default 60 min.
   * @param {string} [o.expectFrom]  SDP connection IP; packets from anywhere else are dropped
   * @param {(msg:string)=>void} [o.log]
   * @param {boolean} [o.asyncHash]  hash in finalize() instead of close() (the logger: close() must be quick)
   */
  constructor(o) {
    this.asyncHash = !!o.asyncHash;
    this.lastFlush = mono();
    this.lastHeader = this.lastFlush;
    this.baseFile = o.file;
    this.file = o.file;
    this.sessionStart = toMono(o.sessionStart); // on the monotonic clock, like every time in here
    this.log = o.log || (() => {});
    this.rollMs = o.rollMs === 0 ? 0 : (o.rollMs || ROLL_MS);
    this.part = 1;
    this.parts = [];             // sealed hour-files { file, bytes, durationMs, sha256, pendingDecode? }
    this.origin = 0;             // session-timeline sample where the current file starts
    this.fd = fs.openSync(o.file, 'w');
    this.codec = null;           // set by the first audio packet (codecs.CODECS entry)
    this.ptMap = new Map();      // negotiated payload types (dynamic ones such as Opus): pt -> codec, or 'dtmf'
    this.rate = 8000;
    fs.writeSync(this.fd, wavHeader(0, this.rate)); // no position: the fd must sit at 44 so PCM is not written over the header
    this.written = 0;            // samples written to the current file
    this.pending = [];           // PCM chunks not yet flushed to disk
    this.rawPending = [];        // deferred codecs: encoded frames not yet flushed
    this.deferredDone = [];      // deferred codecs: closing of each part's .raw/.idx (finalize waits for them)
    this.idxPending = [];        // deferred codecs: (sample position, samples) per packet
    this.buffer = new Map();     // extSeq -> {ts, payload, at}
    this.ssrc = null;
    this.source = null;          // latched sender ip:port (symmetric RTP)
    this.expectFrom = null;      // SDP c= address; null = latch the first valid audio packet
    this.expectPort = null;      // SDP m= port: the sender it names is preferred over any other on that address
    this.sourceExact = false;    // the latched sender is the one the SDP names (address and port)
    this.lastPlacedAt = null;    // wall-clock time of the last placed packet (hold / timestamp-reset)
    this.reanchorOnNext = false; // set when the call comes off hold
    this.baseTs = null;          // RTP timestamp that maps to sample `baseSample`
    if (o.expectFrom) this.expect(o.expectFrom, o.expectPort);
    this.baseSample = 0;
    this.nextSeq = null;         // extended seq we are waiting for
    this.maxSeq = null;
    this.lastArrival = 0;
    this.stats = { received: 0, lost: 0, reordered: 0, duplicates: 0, late: 0, foreign: 0, silenceFilledMs: 0, dtmf: 0, otherCodec: 0, codec: null };
    // where the recording holds silence the logger put there, not audio it received: [{ atMs, ms, why }] on the
    // session timeline. why: start (the stream joined late), lost (packets missing), hold, timestamp-jump (the
    // sender's clock stopped or reset without signalling a hold), source-change, no-packets (none sent: silence
    // suppression), end (padding so every stream ends together)
    this.stats.gaps = [];
    this.stats.gapsOmitted = 0;
    this.gapWhy = null;          // why the next gap exists, when the cause is known before the packet is placed
    // for call quality (ms from the session start): when this stream joined, and its first and last audio packet
    this.stats.joinMs = Math.round(Math.max(0, mono() - this.sessionStart));
    this.stats.firstPacketMs = null;
    this.stats.lastPacketMs = null;
    this.closed = false;
    watch(this);
  }

  /** Stops the timer work on this stream and leaves its file as it is: what a crash does (tests). */
  detach() { unwatch(this); }

  /** Lists a stretch of silence the logger wrote in place of audio (see stats.gaps). */
  noteGap(atSample, samples, why) {
    const ms = Math.round((samples / this.rate) * 1000);
    if (ms < GAP_MIN_MS) return;
    if (this.stats.gaps.length >= GAP_MAX) { this.stats.gapsOmitted++; return; }
    this.stats.gaps.push({ atMs: Math.round((atSample / this.rate) * 1000), ms, why });
  }

  /** Session-timeline sample of the next byte we will write. */
  cursor() { return this.origin + this.written; }

  /**
   * Restrict (or re-latch) to the SDP connection IP. `0.0.0.0` is hold — keep the current source.
   * `port` is the SDP media port. It is a preference, not a filter (a source need not send from the port it
   * names): see acceptSource.
   */
  expect(ip, port) {
    const n = ip ? String(ip).replace(/^::ffff:/, '') : null;
    if (!n || n === '0.0.0.0' || n === '::') return;
    const p = Number(port) || null;
    if (p && p !== this.expectPort) {
      this.expectPort = p;
      if (this.source) this.sourceExact = Number(this.source.split(':').pop()) === p;
    }
    if (n === this.expectFrom) return;
    this.expectFrom = n;
    if (this.source && this.source.split(':')[0] !== n) this.source = null;
  }

  /** Call has come off hold: the next packet is placed by arrival time, not a frozen RTP timestamp. */
  holdEnded() { this.reanchorOnNext = true; }

  /** True if this datagram is from the latched (or expected) sender. Does not latch on its own. */
  acceptSource(rinfo) {
    const ip = (rinfo.address || '').replace(/^::ffff:/, '');
    const from = `${ip}:${rinfo.port}`;
    if (this.expectFrom && ip !== this.expectFrom) { this.stats.foreign++; return false; }
    if (this.source === null) {
      this.source = from;
      this.sourceExact = !this.expectPort || rinfo.port === this.expectPort;
      return true;
    }
    if (from === this.source) return true;
    // Latched on a sender the SDP does not name, and the one it names has now started: that one is this call's
    // audio. The other is most likely an earlier call still sending to this port (its logger-side recording was
    // closed without the source knowing). The SSRC change re-anchors the timeline (gap "source-change").
    if (!this.sourceExact && this.expectFrom && this.expectPort && rinfo.port === this.expectPort) {
      this.stats.relatched = (this.stats.relatched || 0) + 1;
      this.log(`${this.file}: audio now arrives from ${from}, the sender the SDP names — recording it instead of ${this.source}`);
      this.source = from;
      this.sourceExact = true;
      return true;
    }
    this.stats.foreign++;
    return false;
  }

  /** Negotiated payload types from the SDP: a dynamic codec (Opus) or telephone-event ('dtmf'). */
  map(pt, codecOrDtmf) {
    if (pt === null || pt === undefined) return;
    this.ptMap.set(Number(pt), codecOrDtmf === 'dtmf' ? 'dtmf' : codecs.CODECS[codecOrDtmf] || null);
    if (!this.ptMap.get(Number(pt))) this.ptMap.delete(Number(pt));
  }

  /** Raw UDP datagram. */
  onPacket(buf, rinfo) {
    if (this.closed || buf.length < 13 || (buf[0] >> 6) !== 2) return;
    const pt = buf[1] & 0x7f;
    const mapped = this.ptMap.get(pt);
    if (mapped === 'dtmf' || (!mapped && (pt === 101 || pt === 96 || pt === 97))) {
      if (this.source && `${(rinfo.address || '').replace(/^::ffff:/, '')}:${rinfo.port}` === this.source) this.stats.dtmf++;
      return; // never latch on telephone-event
    }
    const codec = mapped || codecs.BY_PT[pt];
    if (!codec) return; // unknown PT: do not latch
    if (!this.acceptSource(rinfo)) return;
    if (!this.codec) {
      this.codec = codec;
      this.rate = codec.rate;
      this.stats.codec = codec.name;
      if (codec.deferred) this.openDeferred();
      fs.writeSync(this.fd, wavHeader(this.written * 2, this.rate), 0, 44, 0); // the sample rate is known now: a crash must not leave 8 kHz in the header
    } else if (codec.name !== this.codec.name && !(codec.rate === 8000 && !codec.deferred && !this.codec.deferred)) {
      this.stats.otherCodec++; // a codec change the WAV cannot follow (G.711 A-law/µ-law switches are fine)
      return;
    }
    let off = 12 + (buf[0] & 0x0f) * 4;
    if (buf[0] & 0x10) { if (buf.length < off + 4) return; off += 4 + buf.readUInt16BE(off + 2) * 4; }
    let end = buf.length;
    if (buf[0] & 0x20) end -= buf[buf.length - 1]; // padding
    if (end <= off) return;
    const seq = buf.readUInt16BE(2);
    const ts = buf.readUInt32BE(4);
    const ssrc = buf.readUInt32BE(8);
    const now = mono();

    if (this.ssrc === null || ssrc !== this.ssrc) {
      // new (or changed) source: flush what we have and re-anchor the timeline at wall-clock time
      this.drain(true);
      const target = this.ssrc === null
        ? Math.max(0, Math.round(((now - this.sessionStart) / 1000) * this.rate))
        : this.cursor() + Math.max(0, Math.round(((now - this.lastArrival) / 1000) * this.rate) - Math.round(this.rate / 50));
      this.gapWhy = this.ssrc === null ? 'start' : 'source-change';
      this.ssrc = ssrc;
      this.baseTs = ts;
      this.baseSample = target;
      this.lastPlacedAt = now;
      this.nextSeq = null;
      this.maxSeq = null;
    }
    // extend the 16-bit sequence number
    let ext = seq;
    if (this.maxSeq !== null) {
      let delta = seq - (this.maxSeq & 0xffff);
      if (delta < -32768) delta += 65536; else if (delta > 32768) delta -= 65536;
      ext = this.maxSeq + delta;
    }
    if (this.nextSeq !== null && ext < this.nextSeq) { this.stats.late++; return; } // already played out / filled
    if (this.buffer.has(ext)) { this.stats.duplicates++; return; }
    if (this.maxSeq !== null && ext < this.maxSeq) this.stats.reordered++;
    if (this.maxSeq === null || ext > this.maxSeq) this.maxSeq = ext;
    if (this.nextSeq === null) this.nextSeq = ext;
    this.buffer.set(ext, { ts, payload: Buffer.from(buf.subarray(off, end)), codec, at: now });
    this.stats.received++;
    this.lastArrival = now;
    const rel = Math.round(Math.max(0, now - this.sessionStart));
    if (this.stats.firstPacketMs === null) this.stats.firstPacketMs = rel;
    this.stats.lastPacketMs = rel;
    this.drain(false);
    this.maybeRoll();
  }

  /** Writes buffered packets in sequence order; gives up on a missing one after JITTER_MS. */
  drain(force) {
    if (this.nextSeq === null) return;
    const now = mono();
    for (;;) {
      const p = this.buffer.get(this.nextSeq);
      if (p) {
        this.buffer.delete(this.nextSeq);
        this.place(p);
        this.nextSeq++;
        continue;
      }
      if (!this.buffer.size) return;
      // the next packet is missing: wait for it unless the oldest buffered packet has waited too long
      const oldest = Math.min(...[...this.buffer.values()].map((x) => x.at));
      if (!force && now - oldest < JITTER_MS) return;
      const nextAvailable = Math.min(...this.buffer.keys());
      this.stats.lost += nextAvailable - this.nextSeq;
      if (!this.gapWhy) this.gapWhy = 'lost';
      this.nextSeq = nextAvailable; // the gap is filled from the timestamp when that packet is placed
    }
  }

  /** Puts a packet's audio at the sample position given by its RTP timestamp, filling any gap with silence. */
  place(p) {
    const perTs = this.codec.perTs;
    const nowAt = p.at || mono();
    let why = this.gapWhy || 'no-packets';
    this.gapWhy = null;
    const delta = (p.ts - this.baseTs) >>> 0; // 32-bit wrap safe
    const rtpSamples = (delta > 0x7fffffff ? -((0x100000000 - delta)) : delta) * perTs;
    let exact = this.baseSample + rtpSamples;
    if (this.lastPlacedAt != null) {
      const wallSamples = ((nowAt - this.lastPlacedAt) / 1000) * this.rate;
      // hold (RTP clock frozen) or a timestamp reset: the two clocks disagree by more than a second
      if (this.reanchorOnNext || Math.abs(wallSamples - rtpSamples) > this.rate * CLOCK_SLACK_SEC) {
        exact = this.baseSample + Math.max(0, wallSamples);
        if (why !== 'start' && why !== 'source-change') why = this.reanchorOnNext ? 'hold' : 'timestamp-jump';
        this.reanchorOnNext = false;
      }
    }
    if (exact - this.cursor() > MAX_GAP_SECONDS * this.rate) exact = this.cursor(); // nonsense jump: re-anchor instead of writing hours of silence
    // the anchor follows every packet: a fixed one reads as "in the past" once the timestamp has moved 2^31 on
    this.baseTs = p.ts;
    this.baseSample = exact; // unrounded, so fractional rates (Opus) do not drift
    this.lastPlacedAt = nowAt;
    let target = Math.round(exact); // session timeline
    const samples = Math.round(this.codec.samples(p.payload));
    const at = this.cursor();
    if (target < at) {
      // overlaps audio already written (e.g. arrived after its gap was filled): keep only the new part (G.711), or drop it
      const skip = at - target;
      if (this.codec.deferred || skip >= p.payload.length) { this.stats.late++; return; }
      p = { ...p, payload: p.payload.subarray(skip) };
      target = at;
    }
    if (target > at) {
      const gap = target - at;
      this.pending.push(Buffer.alloc(gap * 2)); // PCM16 silence
      this.noteGap(at, gap, why);
      this.written += gap;
      this.stats.silenceFilledMs += Math.round((gap / this.rate) * 1000);
    }
    if (this.codec.deferred) {
      // placeholder now, decoded audio written over it when the stream closes
      if (!samples) return;
      const e = Buffer.alloc(8);
      e.writeUInt32LE(this.written, 0);
      e.writeUInt16LE(samples, 4);
      e.writeUInt16LE(p.payload.length, 6); // packet size (Opus packets vary)
      this.idxPending.push(e);
      this.rawPending.push(p.payload);
      this.pending.push(Buffer.alloc(samples * 2));
      this.written += samples;
      return;
    }
    const pcm = codecs.decodeG711(p.payload, p.codec.name);
    this.pending.push(Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));
    this.written += pcm.length;
  }

  tick() {
    try {
      this.drain(false);
      const now = mono();
      if (now - this.lastFlush >= FLUSH_MS) this.flush(); // the jitter buffer drains every 50 ms; disk writes are batched
      if (now - this.lastHeader >= HEADER_EVERY_MS) this.patchHeader();
      this.maybeRoll();
    } catch (err) {
      this.log(`writing ${this.file} failed: ${err.message}`);
    }
  }

  /** Start a new WAV once the current file holds `rollMs` of audio. */
  maybeRoll() {
    if (!this.rollMs || this.closed || !this.written) return;
    if ((this.written / this.rate) * 1000 < this.rollMs) return;
    this.roll();
  }

  roll() {
    this.flush();
    if (!this.written) return;
    this.sealCurrent();
    this.origin += this.written;
    this.written = 0;
    this.part++;
    this.file = partPath(this.baseFile, this.part);
    this.openCurrent();
  }

  openCurrent() {
    this.fd = fs.openSync(this.file, 'w');
    fs.writeSync(this.fd, wavHeader(0, this.rate)); // append PCM after the header (a positioned write would leave the fd at 0)
    if (this.codec && this.codec.deferred) this.openDeferred();
  }

  /** The encoded frames (.raw), their index (.idx) and which decoder they need (.codec), created off the main thread. */
  openDeferred() {
    this.rawOut = new AsyncAppend(`${this.file}.raw`, this.log);
    this.idxOut = new AsyncAppend(`${this.file}.idx`, this.log);
    // .codec: which decoder a recovery after a crash needs
    this.codecWritten = new Promise((resolve) => fs.writeFile(`${this.file}.codec`, this.codec.name, (err) => { if (err) this.log(`writing ${this.file}.codec failed: ${err.message}`); resolve(); }));
  }

  /** Closes the deferred files of the current part; @returns {Promise<void>} once they are complete on disk. */
  closeDeferred() {
    if (!this.rawOut) return Promise.resolve();
    const done = Promise.all([this.rawOut.close(), this.idxOut.close(), this.codecWritten]).then(() => {});
    this.rawOut = this.idxOut = this.codecWritten = undefined;
    this.deferredDone.push(done);
    return done;
  }

  /** Closes the current WAV (header patched, hashed) and records it in `parts`. */
  sealCurrent(allowEmpty = false) {
    if (!this.written && !allowEmpty) {
      try { fs.closeSync(this.fd); } catch { /* already closed */ }
      const file = this.file;
      this.closeDeferred().then(() => { for (const s of ['.raw', '.idx', '.codec']) fs.rm(file + s, { force: true }, () => {}); });
      try { fs.rmSync(this.file, { force: true }); } catch { /* gone */ }
      return;
    }
    fs.writeSync(this.fd, wavHeader(this.written * 2, this.rate), 0, 44, 0);
    fs.closeSync(this.fd);
    this.closeDeferred();
    const deferred = this.codec && this.codec.deferred;
    this.parts.push({
      file: this.file,
      bytes: 44 + this.written * 2,
      durationMs: Math.round((this.written / this.rate) * 1000),
      sha256: deferred || this.asyncHash ? null : hashFile(this.file),
      ...(deferred ? { pendingDecode: this.codec.name } : {}),
    });
  }

  flush() {
    this.lastFlush = mono();
    if (this.pending.length) {
      const data = Buffer.concat(this.pending);
      this.pending = [];
      fs.writeSync(this.fd, data);
    }
    if (this.rawPending.length && this.rawOut) {
      this.rawOut.append(Buffer.concat(this.rawPending));
      this.idxOut.append(Buffer.concat(this.idxPending));
      this.rawPending = [];
      this.idxPending = [];
    }
  }

  patchHeader() {
    if (this.closed) return;
    this.lastHeader = mono();
    try {
      this.flush();
      fs.writeSync(this.fd, wavHeader(this.written * 2, this.rate), 0, 44, 0);
    } catch (err) {
      this.log(`writing ${this.file} failed: ${err.message}`); // e.g. disk full: keep the process (and other calls) alive
    }
  }

  /**
   * Finishes the file. If `untilMs` is given, pads with silence to that wall-clock time so every stream of the
   * session ends together. For G.722 / G.729 the result has `pendingDecode` set: call finalize() before using it.
   * @returns {{file:string, bytes:number, durationMs:number, sha256:string|null, stats:object, pendingDecode?:string}}
   */
  close(untilMs) {
    if (this.closed) return this.result;
    this.drain(true);
    if (untilMs) {
      const target = Math.round(((toMono(untilMs) - this.sessionStart) / 1000) * this.rate);
      const at = this.cursor();
      if (target > at && target - at < MAX_GAP_SECONDS * this.rate) {
        const gap = target - at;
        this.noteGap(at, gap, 'end');
        this.pending.push(Buffer.alloc(gap * 2));
        this.written += gap;
      }
    }
    this.flush();
    unwatch(this);
    this.sealCurrent(this.parts.length === 0);
    this.closed = true;
    const deferred = this.parts.some((p) => p.pendingDecode);
    const bytes = this.parts.reduce((n, p) => n + p.bytes, 0);
    const durationMs = this.parts.reduce((n, p) => n + p.durationMs, 0);
    const last = this.parts[this.parts.length - 1] || { file: this.file, sha256: null };
    this.result = {
      file: last.file, bytes, durationMs, sha256: last.sha256, stats: this.stats, parts: this.parts,
      ...(deferred ? { pendingDecode: this.codec && this.codec.name } : {}),
    };
    return this.result;
  }

  /** After close(): decodes deferred audio into each WAV part and hashes them. G.711 streams are already final. */
  async finalize(ffmpeg) {
    const r = this.close();
    await Promise.all(this.deferredDone); // the encoded frames are all on disk
    const pending = this.parts.filter((p) => p.pendingDecode);
    if (!pending.length) {
      // G.711: only the hashes are left to do (asyncHash)
      for (const p of this.parts) if (!p.sha256) p.sha256 = await hashFileAsync(p.file);
      r.sha256 = this.parts.length ? this.parts[this.parts.length - 1].sha256 : r.sha256;
      return r;
    }
    let decoded = 0;
    const originals = []; // the encoded audio as it arrived, kept beside the WAVs (codecs.js)
    for (const p of pending) {
      let kept = [];
      try {
        const d = await codecs.decodeInto(p.file, p.pendingDecode, ffmpeg);
        decoded += d.samples;
        kept = d.originals || [];
      } catch (err) {
        r.stats.decodeError = err.message; // the WAV keeps silence where the audio would be; quality shows it
        kept = err.originals || [];
      }
      for (const name of kept) {
        const file = path.join(path.dirname(p.file), name);
        originals.push({ file: name, label: codecs.originalLabel(name), sha256: await hashFileAsync(file), bytes: fs.statSync(file).size });
      }
      delete p.pendingDecode;
      p.sha256 = await hashFileAsync(p.file);
    }
    r.stats.decoded = decoded;
    r.originals = originals;
    delete r.pendingDecode;
    r.sha256 = this.parts[this.parts.length - 1].sha256;
    r.parts = this.parts;
    return r;
  }
}

module.exports = { StreamWriter, wavHeader, hashFile, hashFileAsync, partPath, ROLL_MS, mono };
