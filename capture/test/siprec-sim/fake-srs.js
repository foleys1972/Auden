#!/usr/bin/env node
'use strict';
/**
 * fake-srs — a throwaway SIPREC recorder for checking siprec-sim (and, later,
 * as a reference to compare the real recorder against).
 *
 *  - answers SIPREC INVITEs on UDP and TCP (same port)
 *  - validates each INVITE with the repo's lib/payload-parser.js
 *  - counts RTP per stream: received, lost (sequence gaps), out-of-order, duplicates
 *  - optionally writes one WAV per stream (--out <dir>)
 *
 *   node test/siprec-sim/fake-srs.js --port 5070 [--ip 0.0.0.0] [--out recordings]
 */
const dgram = require('dgram');
const net = require('net');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const transform = require('sdp-transform');
const sip = require('./sip');
const g711 = require('./g711');
const parseSiprecPayload = require('../../lib/payload-parser');

const quietLogger = { info() {}, warn() {}, error() {}, debug() {} };

class StreamReceiver {
  constructor(label, ip) {
    this.label = label;
    this.ip = ip;
    this.received = 0;
    this.duplicates = 0;
    this.outOfOrder = 0;
    this.ssrcChanges = 0;
    this.ssrc = null;
    this.firstExt = null;
    this.maxExt = null;
    this.cycles = 0;
    this.seen = new Set();
    this.packets = []; // {ext, payload} for WAV writing
    this.pt = null;
  }

  bind() {
    return new Promise((resolve, reject) => {
      this.sock = dgram.createSocket('udp4');
      this.sock.once('error', reject);
      this.sock.on('message', (b) => this.onPacket(b));
      this.sock.bind(0, this.ip, () => {
        this.sock.removeListener('error', reject);
        this.port = this.sock.address().port;
        resolve(this.port);
      });
    });
  }

  onPacket(b) {
    if (b.length < 12 || (b[0] >> 6) !== 2) return;
    const pt = b[1] & 0x7F;
    if (pt === 101) return; // DTMF
    const seq = b.readUInt16BE(2);
    const ssrc = b.readUInt32BE(8);
    if (this.ssrc !== null && ssrc !== this.ssrc) { this.ssrcChanges++; this.seen.clear(); this.firstExt = null; }
    this.ssrc = ssrc;
    this.pt = pt;
    // extend the 16-bit sequence number relative to the highest seen
    let ext;
    if (this.firstExt === null) { ext = seq; this.firstExt = seq; this.maxExt = seq; this.cycles = 0; } else {
      const maxSeq = this.maxExt & 0xFFFF;
      let delta = seq - maxSeq;
      if (delta < -32768) { this.cycles += 65536; delta += 65536; } else if (delta > 32768) delta -= 65536;
      ext = this.maxExt + delta;
      if (ext > this.maxExt) this.maxExt = ext;
    }
    if (this.seen.has(ext)) { this.duplicates++; return; }
    if (ext < this.maxExt) this.outOfOrder++;
    this.seen.add(ext);
    this.received++;
    if (this.keepAudio) this.packets.push({ ext, payload: Buffer.from(b.subarray(12 + (b[0] & 0x0F) * 4)) });
  }

  stats() {
    const expected = this.firstExt === null ? 0 : this.maxExt - this.firstExt + 1;
    return {
      label: this.label, received: this.received, expected, lost: Math.max(0, expected - this.received),
      outOfOrder: this.outOfOrder, duplicates: this.duplicates, ssrcChanges: this.ssrcChanges,
      codec: this.pt === null ? null : g711.CODEC_BY_PT[this.pt],
    };
  }

  /** Writes 8 kHz PCM16 WAV in sequence order, filling lost packets with silence. */
  writeWav(file) {
    if (!this.packets.length || this.pt === null) return null;
    const codec = g711.CODEC_BY_PT[this.pt] || 'pcma';
    this.packets.sort((a, b) => a.ext - b.ext);
    const chunks = [];
    let prev = null;
    for (const p of this.packets) {
      if (prev !== null) for (let gap = p.ext - prev - 1; gap > 0; gap--) chunks.push(Buffer.alloc(160, g711.SILENCE[codec]));
      chunks.push(p.payload);
      prev = p.ext;
    }
    const pcm = g711.decode(Buffer.concat(chunks), codec);
    const data = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    const hdr = Buffer.alloc(44);
    hdr.write('RIFF', 0); hdr.writeUInt32LE(36 + data.length, 4); hdr.write('WAVE', 8);
    hdr.write('fmt ', 12); hdr.writeUInt32LE(16, 16); hdr.writeUInt16LE(1, 20); hdr.writeUInt16LE(1, 22);
    hdr.writeUInt32LE(8000, 24); hdr.writeUInt32LE(16000, 28); hdr.writeUInt16LE(2, 32); hdr.writeUInt16LE(16, 34);
    hdr.write('data', 36); hdr.writeUInt32LE(data.length, 40);
    fs.writeFileSync(file, Buffer.concat([hdr, data]));
    return file;
  }

  close() { try { this.sock.close(); } catch { /* closed */ } }
}

class FakeSrs extends EventEmitter {
  constructor({ ip = '0.0.0.0', port = 5070, outDir = null, log = () => {} } = {}) {
    super();
    Object.assign(this, { ip, port, outDir, log });
    this.calls = new Map();
    this.rtpIp = ip;
  }

  /** port 0 = pick a free port usable for both UDP and TCP (Windows reserves some ranges for Hyper-V). */
  async start() {
    if (this.port) return this.listen(this.port);
    for (let attempt = 0; attempt < 30; attempt++) {
      const port = 20000 + Math.floor(Math.random() * 10000);
      try { await this.listen(port); return undefined; } catch { await this.closeSockets(); } // eslint-disable-line no-await-in-loop
    }
    throw new Error('no free port found for UDP+TCP');
  }

  listen(port) {
    const listenUdp = new Promise((resolve, reject) => {
      this.udp = dgram.createSocket('udp4');
      this.udp.once('error', reject);
      this.udp.on('message', (b, rinfo) => this.onText(b.toString('utf8'), (t) => this.udp.send(Buffer.from(t), rinfo.port, rinfo.address), 'udp'));
      this.udp.bind(port, this.ip, () => { this.udp.removeListener('error', reject); resolve(); });
    });
    return listenUdp.then(() => new Promise((resolve, reject) => {
      this.tcp = net.createServer((sock) => {
        sock.setNoDelay(true);
        const framer = new sip.StreamFramer((t) => this.onText(t, (r) => sock.write(r), 'tcp'));
        sock.on('data', (c) => framer.push(c));
        sock.on('error', () => {});
      });
      this.tcp.once('error', reject);
      this.tcp.listen(port, this.ip, () => { this.port = port; resolve(); });
    }));
  }

  closeSockets() {
    return new Promise((resolve) => {
      try { if (this.udp) this.udp.close(); } catch { /* not open */ }
      this.udp = null;
      if (this.tcp && this.tcp.listening) this.tcp.close(() => resolve()); else resolve();
      this.tcp = null;
    });
  }

  stop() {
    for (const c of this.calls.values()) c.streams.forEach((s) => s.close());
    this.calls.clear();
    return this.closeSockets();
  }

  onText(text, send, transportName) {
    let msg;
    try { msg = sip.parseMessage(text); } catch (err) { this.log(`unparseable message: ${err.message}`); return; }
    if (!msg.isRequest) return;
    const reply = (status, reason, opts) => send(sip.buildResponse(msg, status, reason, opts));
    const callId = sip.header(msg, 'call-id');
    const call = this.calls.get(callId);
    switch (msg.method) {
      case 'INVITE':
        if (!call) this.onInvite(msg, reply, transportName).catch((err) => { this.log(`INVITE error: ${err.message}`); reply(500, 'Server Error'); });
        else this.onReinvite(call, msg, reply);
        return;
      case 'ACK':
        return;
      case 'BYE':
        reply(200, 'OK');
        if (call) this.endCall(call);
        return;
      default:
        reply(200, 'OK');
    }
  }

  async onInvite(msg, reply, transportName) {
    const callId = sip.header(msg, 'call-id');
    reply(100, 'Trying');
    const warnings = [];
    if (!/\bsiprec\b/i.test(sip.header(msg, 'require') || '')) warnings.push('missing "Require: siprec"');
    if (!/\+sip\.src/.test(sip.header(msg, 'contact') || '')) warnings.push('Contact lacks +sip.src');
    const parts = sip.parseMultipart(sip.header(msg, 'content-type'), msg.body);
    let parsed;
    try {
      parsed = await parseSiprecPayload({ req: { payload: parts.map((p) => ({ type: p.type, content: p.content })) }, logger: quietLogger });
    } catch (err) {
      this.log(`rejecting ${callId}: ${err.message}`);
      reply(488, 'Not Acceptable Here');
      this.emit('rejected', { callId, error: err.message });
      return;
    }
    const sdpPart = parts.find((p) => p.type.toLowerCase() === 'application/sdp');
    const offer = transform.parse(sdpPart.content);
    const audio = offer.media.filter((m) => m.type === 'audio');
    const streams = audio.map((m, i) => new StreamReceiver(String(m.label || i + 1), this.rtpIp));
    streams.forEach((s) => { s.keepAudio = !!this.outDir; });
    await Promise.all(streams.map((s) => s.bind()));
    const call = {
      callId, transport: transportName, toTag: sip.newTag(), streams, warnings, offer,
      caller: parsed.caller, callee: parsed.callee, recordingSessionId: parsed.recordingSessionId,
      reinvites: 0, holds: 0, startedAt: Date.now(), sdpVersion: 0, sessionId: Date.now(),
    };
    this.calls.set(callId, call);
    this.log(`INVITE ${callId} (${transportName}) caller=${call.caller && call.caller.aor} callee=${call.callee && call.callee.aor} streams=${streams.map((s) => `${s.label}:${s.port}`).join(',')}${warnings.length ? ` WARN: ${warnings.join('; ')}` : ''}`);
    this.answer(call, msg, reply, audio);
  }

  onReinvite(call, msg, reply) {
    call.reinvites++;
    const parts = sip.parseMultipart(sip.header(msg, 'content-type'), msg.body);
    const sdpPart = parts.find((p) => p.type.toLowerCase() === 'application/sdp');
    const audio = sdpPart ? transform.parse(sdpPart.content).media.filter((m) => m.type === 'audio') : [];
    const inactive = audio.some((m) => m.direction === 'inactive');
    if (inactive && !call.held) call.holds++; // count transitions, not refreshes made while held
    call.held = inactive;
    this.answer(call, msg, reply, audio);
  }

  answer(call, msg, reply, offeredAudio) {
    const listenIp = this.rtpIp === '0.0.0.0' ? (sip.uriOf(msg.uri).split('@')[1] || '127.0.0.1').split(':')[0] : this.rtpIp;
    call.sdpVersion++;
    const lines = ['v=0', `o=fake-srs ${call.sessionId} ${call.sdpVersion} IN IP4 ${listenIp}`, 's=fake-srs', `c=IN IP4 ${listenIp}`, 't=0 0'];
    call.streams.forEach((s, i) => {
      const m = offeredAudio[i] || {};
      const rtp = (m.rtp || []).find((r) => [0, 8].includes(r.payload)) || { payload: 8, codec: 'PCMA', rate: 8000 };
      lines.push(
        `m=audio ${s.port} RTP/AVP ${rtp.payload}`,
        `a=rtpmap:${rtp.payload} ${rtp.codec}/${rtp.rate || 8000}`,
        `a=label:${s.label}`,
        m.direction === 'inactive' ? 'a=inactive' : 'a=recvonly',
      );
    });
    const contact = `<sip:fake-srs@${listenIp}:${this.port}${call.transport === 'tcp' ? ';transport=tcp' : ''}>`;
    reply(200, 'OK', { toTag: call.toTag, extra: [['Contact', contact], ['Content-Type', 'application/sdp']], body: `${lines.join('\r\n')}\r\n` });
  }

  endCall(call) {
    this.calls.delete(call.callId);
    // let in-flight RTP land before closing sockets
    setTimeout(() => {
      call.streams.forEach((s) => s.close());
      const wavs = [];
      if (this.outDir) {
        fs.mkdirSync(this.outDir, { recursive: true });
        const safe = call.callId.replace(/[^\w.-]/g, '_');
        for (const s of call.streams) {
          const f = s.writeWav(path.join(this.outDir, `${safe}-stream${s.label}.wav`));
          if (f) wavs.push(f);
        }
      }
      const summary = {
        callId: call.callId, transport: call.transport, caller: call.caller, callee: call.callee,
        recordingSessionId: call.recordingSessionId, reinvites: call.reinvites, holds: call.holds,
        durationMs: Date.now() - call.startedAt, warnings: call.warnings,
        streams: call.streams.map((s) => s.stats()), wavs,
      };
      this.log(`BYE ${call.callId}: ${summary.streams.map((s) => `stream ${s.label} rx=${s.received} lost=${s.lost} ooo=${s.outOfOrder}`).join(' | ')}${wavs.length ? ` → ${wavs.join(', ')}` : ''}`);
      this.emit('call-ended', summary);
    }, 200);
  }
}

module.exports = { FakeSrs };

if (require.main === module) {
  const args = process.argv.slice(2);
  const get = (k, d) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : d; };
  const srs = new FakeSrs({
    ip: get('ip', '0.0.0.0'),
    port: Number(get('port', 5070)),
    outDir: get('out', null),
    log: (l) => console.log(`${new Date().toISOString().slice(11, 23)} ${l}`),
  });
  srs.start().then(() => {
    console.log(`fake-srs listening on UDP+TCP ${srs.ip}:${srs.port}${srs.outDir ? `, writing WAVs to ${srs.outDir}` : ''}`);
    console.log(`waiting for calls — in another terminal run: node test\\siprec-sim\\siprec-sim.js --target 127.0.0.1:${srs.port}`);
    console.log('Ctrl+C to stop');
  });
  process.on('SIGINT', () => srs.stop().then(() => process.exit(0)));
}
