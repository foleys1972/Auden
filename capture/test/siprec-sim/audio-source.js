'use strict';
/**
 * Audio sources for the simulator. Every source yields 8 kHz mono 16-bit PCM
 * through read(n) and loops forever.
 *
 *   tone:440            sine tone
 *   path\to\file.wav    PCM16 / A-law / µ-law WAV, any rate (resampled), mono or stereo
 *   path\to\file.pcap   first RTP stream (PT 0 or 8) found in a capture
 *
 * TalkGate wraps a source with a talk/silence cycle so the two legs take turns,
 * which gives VAD and speaker labelling something realistic to work on.
 */
const fs = require('fs');
const path = require('path');
const g711 = require('./g711');

const RATE = 8000;

class LoopingPcm {
  constructor(samples, label) {
    if (!samples.length) throw new Error(`${label}: no audio samples`);
    this.samples = samples;
    this.pos = 0;
    this.label = label;
  }
  read(n) {
    const out = new Int16Array(n);
    for (let i = 0; i < n; i++) {
      out[i] = this.samples[this.pos];
      this.pos = (this.pos + 1) % this.samples.length;
    }
    return out;
  }
}

class ToneSource {
  constructor(freq, amplitude = 8000) {
    this.step = (2 * Math.PI * freq) / RATE;
    this.phase = 0;
    this.amplitude = amplitude;
    this.label = `tone:${freq}`;
  }
  read(n) {
    const out = new Int16Array(n);
    for (let i = 0; i < n; i++) {
      out[i] = Math.round(Math.sin(this.phase) * this.amplitude);
      this.phase += this.step;
    }
    this.phase %= 2 * Math.PI;
    return out;
  }
}

/** Gates a source: talks for talkMs, silent for silentMs, starting offsetMs into the cycle. */
class TalkGate {
  constructor(source, { talkMs, silentMs, offsetMs = 0 }) {
    this.source = source;
    this.talk = (talkMs * RATE) / 1000;
    this.cycle = ((talkMs + silentMs) * RATE) / 1000;
    this.pos = Math.round((offsetMs * RATE) / 1000) % this.cycle;
    this.label = `${source.label} gated ${talkMs}/${silentMs}ms`;
  }
  read(n) {
    const out = new Int16Array(n);
    // read the source only while talking, so speech resumes where it left off
    for (let i = 0; i < n; i++) {
      if (this.pos < this.talk) out[i] = this.source.read(1)[0];
      this.pos = (this.pos + 1) % this.cycle;
    }
    return out;
  }
}

function resample(samples, fromRate) {
  if (fromRate === RATE) return samples;
  const ratio = fromRate / RATE;
  const outLen = Math.floor(samples.length / ratio);
  const out = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const x = i * ratio;
    const i0 = Math.floor(x);
    const i1 = Math.min(i0 + 1, samples.length - 1);
    const f = x - i0;
    out[i] = Math.round(samples[i0] * (1 - f) + samples[i1] * f);
  }
  return out;
}

/** @param {number} channel 0-based channel to use for stereo files */
function readWav(file, channel = 0) {
  const buf = fs.readFileSync(file);
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error(`${file}: not a RIFF/WAVE file`);
  }
  let fmt;
  let data;
  for (let off = 12; off + 8 <= buf.length;) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === 'fmt ') {
      fmt = {
        format: buf.readUInt16LE(body),
        channels: buf.readUInt16LE(body + 2),
        rate: buf.readUInt32LE(body + 4),
        bits: buf.readUInt16LE(body + 14),
      };
    } else if (id === 'data') {
      data = buf.subarray(body, Math.min(body + size, buf.length));
    }
    off = body + size + (size & 1);
  }
  if (!fmt || !data) throw new Error(`${file}: missing fmt or data chunk`);
  const ch = Math.min(channel, fmt.channels - 1);
  let samples;
  if (fmt.format === 1 && fmt.bits === 16) {
    const frames = Math.floor(data.length / (2 * fmt.channels));
    samples = new Int16Array(frames);
    for (let i = 0; i < frames; i++) samples[i] = data.readInt16LE((i * fmt.channels + ch) * 2);
  } else if ((fmt.format === 6 || fmt.format === 7) && fmt.bits === 8) {
    const codec = fmt.format === 6 ? 'pcma' : 'pcmu';
    const frames = Math.floor(data.length / fmt.channels);
    const bytes = new Uint8Array(frames);
    for (let i = 0; i < frames; i++) bytes[i] = data[i * fmt.channels + ch];
    samples = g711.decode(bytes, codec);
  } else {
    throw new Error(`${file}: unsupported WAV format ${fmt.format}/${fmt.bits}-bit (use PCM16, A-law or µ-law)`);
  }
  return resample(samples, fmt.rate);
}

/** Extracts the first G.711 RTP stream (by SSRC) from a classic libpcap file. */
function readPcap(file) {
  const buf = fs.readFileSync(file);
  const magic = buf.readUInt32LE(0);
  let le;
  if (magic === 0xa1b2c3d4 || magic === 0xa1b23c4d) le = true;
  else if (magic === 0xd4c3b2a1 || magic === 0x4d3cb2a1) le = false;
  else throw new Error(`${file}: not a libpcap file (pcapng is not supported — save as pcap)`);
  const u32 = (o) => (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
  const linkType = u32(20);
  const payloads = [];
  let ssrc = null;
  let codec = null;
  for (let off = 24; off + 16 <= buf.length;) {
    const incl = u32(off + 8);
    const pkt = buf.subarray(off + 16, off + 16 + incl);
    off += 16 + incl;
    let ip;
    if (linkType === 1) { // Ethernet, optional 802.1Q tags
      let eth = 12;
      let type = pkt.readUInt16BE(eth);
      while (type === 0x8100 || type === 0x88a8) { eth += 4; type = pkt.readUInt16BE(eth); }
      if (type !== 0x0800) continue;
      ip = eth + 2;
    } else if (linkType === 113) ip = 16; // Linux cooked
    else if (linkType === 276) ip = 20; // Linux cooked v2
    else if (linkType === 0 || linkType === 108) ip = 4; // loopback
    else if (linkType === 101 || linkType === 228) ip = 0; // raw IPv4
    else throw new Error(`${file}: unsupported link type ${linkType}`);
    if (pkt.length < ip + 20 || (pkt[ip] >> 4) !== 4 || pkt[ip + 9] !== 17) continue;
    const udp = ip + (pkt[ip] & 0x0F) * 4;
    const rtp = udp + 8;
    if (pkt.length < rtp + 12 || (pkt[rtp] >> 6) !== 2) continue;
    const pt = pkt[rtp + 1] & 0x7F;
    if (!(pt in g711.CODEC_BY_PT)) continue;
    const pktSsrc = pkt.readUInt32BE(rtp + 8);
    if (ssrc === null) { ssrc = pktSsrc; codec = g711.CODEC_BY_PT[pt]; }
    if (pktSsrc !== ssrc) continue;
    let hdr = 12 + (pkt[rtp] & 0x0F) * 4;
    if (pkt[rtp] & 0x10) hdr += 4 + pkt.readUInt16BE(rtp + hdr + 2) * 4; // header extension
    payloads.push(g711.decode(pkt.subarray(rtp + hdr), codec));
  }
  if (!payloads.length) throw new Error(`${file}: no G.711 RTP packets found`);
  const total = payloads.reduce((n, p) => n + p.length, 0);
  const out = new Int16Array(total);
  let pos = 0;
  for (const p of payloads) { out.set(p, pos); pos += p.length; }
  return out;
}

/**
 * @param {string} spec  "tone:<hz>", a .wav path (append "#1" for the right channel) or a .pcap path
 */
function createSource(spec) {
  const tone = /^tone:(\d+(?:\.\d+)?)$/i.exec(spec);
  if (tone) return new ToneSource(Number(tone[1]));
  const [file, chan] = spec.split('#');
  const ext = path.extname(file).toLowerCase();
  if (ext === '.wav') return new LoopingPcm(readWav(file, Number(chan || 0)), spec);
  if (ext === '.pcap') return new LoopingPcm(readPcap(file), spec);
  throw new Error(`unknown audio source "${spec}" (use tone:<hz>, .wav or .pcap)`);
}

module.exports = { createSource, TalkGate, ToneSource, readWav, readPcap, RATE };
