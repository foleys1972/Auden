'use strict';
/**
 * Sends one SIPREC participant stream: 20 ms G.711 RTP packets, paced against
 * a monotonic clock, with optional injected loss and reordering.
 */
const dgram = require('dgram');
const crypto = require('crypto');
const g711 = require('./g711');
const { opusPackets } = require('./opus-packets');

const PTIME_MS = 20;
const SAMPLES = 160; // 20 ms at 8 kHz

class RtpStream {
  /**
   * @param {object} o
   * @param {string} o.label      SIPREC stream label ("1" / "2")
   * @param {'pcma'|'pcmu'} o.codec
   * @param {{read(n:number):Int16Array}} o.source
   * @param {number} [o.loss]     probability 0..1 a packet is dropped
   * @param {number} [o.reorder]  probability 0..1 a packet is swapped with the next
   * @param {string} o.localIp
   */
  constructor(o) {
    Object.assign(this, { loss: 0, reorder: 0 }, o);
    this.pt = g711.PAYLOAD_TYPE[o.codec];
    if (o.codec === 'opus') { this.opus = opusPackets(); this.opusAt = crypto.randomBytes(2).readUInt16BE(0) % this.opus.length; }
    this.ssrc = crypto.randomBytes(4).readUInt32BE(0);
    this.seq = crypto.randomBytes(2).readUInt16BE(0);
    this.ts = crypto.randomBytes(4).readUInt32BE(0);
    this.state = 'idle'; // idle | sending | held | stopped
    this.marker = true;
    this.held = null;
    this.stats = { sent: 0, dropped: 0, reordered: 0, late: 0 };
  }

  bind() {
    return new Promise((resolve, reject) => {
      this.sock = dgram.createSocket('udp4');
      this.sock.once('error', reject);
      this.sock.on('message', () => {}); // ignore RTCP/anything the recorder sends back
      this.sock.bind(0, this.localIp, () => {
        this.sock.removeListener('error', reject);
        this.sock.on('error', () => {});
        this.localPort = this.sock.address().port;
        resolve(this.localPort);
      });
    });
  }

  start(remoteIp, remotePort, nowMs) {
    this.remoteIp = remoteIp;
    this.remotePort = remotePort;
    this.nextDue = nowMs;
    this.state = 'sending';
  }

  hold(nowMs) {
    if (this.state !== 'sending') return;
    this.state = 'held';
    this.heldAt = nowMs;
    this.flushReorder();
  }

  /** On resume the RTP timestamp jumps by the hold time, as a real SBC's would. */
  resume(nowMs) {
    if (this.state !== 'held') return;
    this.ts = (this.ts + Math.round((nowMs - this.heldAt) * 8)) >>> 0;
    this.nextDue = nowMs;
    this.marker = true;
    this.state = 'sending';
  }

  /** Called by the scheduler; sends every packet that is due (catches up after timer stalls). */
  tick(nowMs) {
    if (this.state !== 'sending') return;
    let burst = 0;
    while (this.nextDue <= nowMs && burst < 50) {
      if (nowMs - this.nextDue > PTIME_MS) this.stats.late++;
      this.sendOne();
      this.nextDue += PTIME_MS;
      burst++;
    }
  }

  sendOne() {
    // Opus: the next pre-encoded packet (20 ms = 960 ticks of its 48 kHz clock)
    const payload = this.opus ? this.opus[this.opusAt++ % this.opus.length] : g711.encode(this.source.read(SAMPLES), this.codec);
    const pkt = Buffer.allocUnsafe(12 + payload.length);
    pkt[0] = 0x80;
    pkt[1] = (this.marker ? 0x80 : 0) | this.pt;
    pkt.writeUInt16BE(this.seq, 2);
    pkt.writeUInt32BE(this.ts, 4);
    pkt.writeUInt32BE(this.ssrc, 8);
    payload.copy(pkt, 12);
    this.marker = false;
    this.seq = (this.seq + 1) & 0xFFFF;
    this.ts = (this.ts + (this.opus ? 960 : SAMPLES)) >>> 0;

    if (Math.random() < this.loss) { this.stats.dropped++; return; }
    if (this.held) {
      // send the current packet first, then the one held back → out of order
      this.transmit(pkt);
      this.transmit(this.held);
      this.held = null;
      return;
    }
    if (Math.random() < this.reorder) { this.held = pkt; this.stats.reordered++; return; }
    this.transmit(pkt);
  }

  flushReorder() {
    if (this.held) { this.transmit(this.held); this.held = null; }
  }

  transmit(pkt) {
    this.sock.send(pkt, this.remotePort, this.remoteIp);
    this.stats.sent++;
  }

  stop() {
    if (this.state === 'sending') this.flushReorder();
    this.state = 'stopped';
    if (this.sock) { try { this.sock.close(); } catch { /* already closed */ } this.sock = null; }
  }
}

/** One timer drives every stream; due-time pacing absorbs Windows' ~15.6 ms timer granularity. */
class Scheduler {
  constructor() {
    this.streams = new Set();
    this.t0 = process.hrtime.bigint();
  }
  now() { return Number(process.hrtime.bigint() - this.t0) / 1e6; }
  add(s) { this.streams.add(s); this.ensure(); }
  remove(s) { this.streams.delete(s); if (!this.streams.size) this.halt(); }
  ensure() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      const now = this.now();
      for (const s of this.streams) s.tick(now);
    }, 5);
  }
  halt() { clearInterval(this.timer); this.timer = null; }
}

module.exports = { RtpStream, Scheduler, PTIME_MS, SAMPLES };
