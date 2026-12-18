#!/usr/bin/env node
'use strict';
/**
 * Opus recording, in one process with no console:
 *   - an offer with Opus on a dynamic payload type (96, which older code took for telephone-event) is answered with
 *     Opus on the sender's own number
 *   - real speech, Opus-encoded by ffmpeg and sent as RTP (20 ms packets, one lost), is recorded as a 16 kHz WAV
 *     of the call's length that follows ffmpeg's own decoding of the same packets
 *   - Opus left over after a crash is decoded when the logger starts again
 *   - the logger's own offer (CUCM delayed offer) includes Opus
 *
 *   node test/resilience/opus-test.js
 */
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const dgram = require('dgram');
const { execFileSync } = require('child_process');
const sip = require('../../common/sip');
const { Srs } = require('../../recorder/lib/srs');
const wav = require('../../server/services/wav');

const ROOT = path.join(__dirname, '..', '..');
const FFMPEG = path.join(ROOT, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'siprec-opus-'));
const IP = '127.0.0.1';
const quiet = { info() {}, warn() {}, error() {}, debug() {}, child() { return quiet; } };
let fails = 0;
const check = (ok, label, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra !== '' ? ` — ${extra}` : ''}`); if (!ok) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Packets of an Ogg file (header packets included). */
function oggPackets(b) {
  const out = [];
  let cur = [];
  let o = 0;
  while (o + 27 <= b.length && b.toString('ascii', o, o + 4) === 'OggS') {
    const n = b[o + 26];
    let p = o + 27 + n;
    for (let i = 0; i < n; i++) { const l = b[o + 27 + i]; cur.push(b.subarray(p, p + l)); p += l; if (l < 255) { out.push(Buffer.concat(cur)); cur = []; } }
    o = p;
  }
  return out;
}

class Source {
  constructor(port) { this.port = port; this.callId = `${sip.rand(10)}@opus-test`; this.fromTag = sip.newTag(); }
  async invite(payloads, maps) {
    this.sock = net.connect({ host: IP, port: this.port });
    await new Promise((r) => this.sock.once('connect', r));
    this.waiters = [];
    const framer = new sip.StreamFramer((t) => { const m = sip.parseMessage(t); if (!m.isRequest && m.status >= 200) { const w = this.waiters.shift(); if (w) w(m); } });
    this.sock.on('data', (d) => framer.push(d));
    this.rtp = dgram.createSocket('udp4');
    await new Promise((r) => this.rtp.bind(0, IP, r));
    const sdp = ['v=0', `o=src 1 1 IN IP4 ${IP}`, 's=-', `c=IN IP4 ${IP}`, 't=0 0', `m=audio ${this.rtp.address().port} RTP/AVP ${payloads}`, ...maps, 'a=label:1', 'a=sendonly', ''].join('\r\n');
    const meta = '<?xml version="1.0" encoding="UTF-8"?><recording xmlns="urn:ietf:params:xml:ns:recording:1"><datamode>complete</datamode></recording>';
    const body = ['--b1', 'Content-Type: application/sdp', '', sdp, '--b1', 'Content-Type: application/rs-metadata+xml', 'Content-Disposition: recording-session', '', meta, '--b1--', ''].join('\r\n');
    const res = new Promise((r) => this.waiters.push(r));
    this.send('INVITE', 1, body, 'multipart/mixed;boundary=b1');
    const r = await res;
    this.toTag = sip.tagOf(sip.header(r, 'to'));
    this.answer = r.body;
    this.remotePort = Number((/m=audio (\d+)/.exec(r.body) || [])[1]);
    this.send('ACK', 1, '', null);
    return r;
  }
  send(method, cseq, body, ct) {
    const lines = [`${method} sip:srs@${IP}:${this.port};transport=tcp SIP/2.0`, `Via: SIP/2.0/TCP ${IP}:${this.sock.localPort};branch=z9hG4bK${sip.rand(8)}`, 'Max-Forwards: 70',
      `From: <sip:src@${IP}>;tag=${this.fromTag}`, `To: <sip:srs@${IP}>${this.toTag ? `;tag=${this.toTag}` : ''}`, `Call-ID: ${this.callId}`, `CSeq: ${cseq} ${method}`,
      `Contact: <sip:src@${IP}:${this.sock.localPort};transport=tcp>`, ...(ct ? [`Content-Type: ${ct}`] : []), `Content-Length: ${Buffer.byteLength(body)}`];
    this.sock.write(`${lines.join('\r\n')}\r\n\r\n${body}`);
  }
  async stream(pt, frames, skip = new Set()) {
    const t0 = Date.now();
    for (let i = 0; i < frames.length; i++) {
      const h = Buffer.alloc(12);
      h[0] = 0x80; h[1] = pt; h.writeUInt16BE(i & 0xffff, 2); h.writeUInt32BE(i * 960, 4); h.writeUInt32BE(0x0b05, 8);
      if (!skip.has(i)) this.rtp.send(Buffer.concat([h, frames[i]]), this.remotePort, IP);
      await sleep(20);
    }
    this.sentMs = Date.now() - t0;
  }
  async bye() { const res = new Promise((r) => this.waiters.push(r)); this.send('BYE', 2, '', null); await res; this.sock.destroy(); this.rtp.close(); }
}
const sessions = (dir) => fs.readdirSync(dir).map((d) => path.join(dir, d)).filter((d) => fs.existsSync(path.join(d, 'session.json')))
  .map((d) => ({ dir: d, s: JSON.parse(fs.readFileSync(path.join(d, 'session.json'), 'utf8')) }));
async function waitSession(dir, callId) {
  for (let i = 0; i < 60; i++) { const x = sessions(dir).find((y) => y.s.siprecCallId === callId); if (x) return x; await sleep(200); }
  return null;
}
/** Best normalised correlation of b against a, over lags 0..maxLag (b delayed). */
function correlate(a, b, from, len, maxLag) {
  let best = { r: -1, lag: 0 };
  for (let lag = 0; lag <= maxLag; lag++) {
    let ab = 0; let aa = 0; let bb = 0;
    for (let i = from; i < from + len; i++) { const x = a[i]; const y = b[i + lag] || 0; ab += x * y; aa += x * x; bb += y * y; }
    const r = ab / Math.sqrt(aa * bb || 1);
    if (r > best.r) best = { r, lag };
  }
  return best;
}
const samples = (buf) => { const out = new Float64Array(buf.length >> 1); for (let i = 0; i < out.length; i++) out[i] = buf.readInt16LE(i * 2); return out; };

(async () => {
  const L = new Srs({
    cfg: { sipIp: IP, sipPort: 5501, tcp: true, udp: false, advertiseIp: IP, rtpIp: IP, rtpPortMin: 48100, rtpPortMax: 48139, allowedSbcAddresses: [IP],
      maxSessions: 10, spoolDir: path.join(TMP, 'spool'), rtpTimeoutSec: 30, maxCallSec: 0, recorderId: 601, ffmpegPath: FFMPEG },
    log: quiet,
  });
  await L.start();

  // speech, Opus-encoded by ffmpeg (20 ms packets)
  const tts = path.join(TMP, 'tts.wav');
  execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; '
    + '$f = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono); '
    + `$s.SetOutputToWaveFile('${tts}', $f); $s.Speak('Offer ten million euro dollar at one one seven five. Mine.'); $s.Dispose()`], { timeout: 60000 });
  const ogg = path.join(TMP, 'speech.ogg');
  execFileSync(FFMPEG, ['-nostdin', '-y', '-loglevel', 'error', '-i', tts, '-t', '4', '-ar', '48000', '-ac', '1', '-c:a', 'opus', '-strict', '-2', '-b:a', '32k', ogg]);
  const frames = oggPackets(fs.readFileSync(ogg)).slice(2); // after OpusHead and OpusTags
  const LOST = 60;

  const a = new Source(5501);
  await a.invite('96 0', ['a=rtpmap:96 opus/48000/2', 'a=fmtp:96 useinbandfec=1', 'a=rtpmap:0 PCMU/8000']);
  check(/m=audio \d+ RTP\/AVP 96\b/.test(a.answer) && /a=rtpmap:96 opus\/48000\/2/.test(a.answer), 'Opus on dynamic payload type 96 is answered as Opus on 96', (/m=audio[^\r]*/.exec(a.answer) || [''])[0]);
  await a.stream(96, frames, new Set([LOST]));
  await a.bye();
  const sa = await waitSession(L.cfg.spoolDir, a.callId);
  const st = sa && sa.s.streams[0];
  const fa = sa && path.join(sa.dir, st.file);
  const ia = fa && wav.info(fa);
  check(sa && st.codec === 'opus' && ia.sampleRate === 16000 && Math.abs(ia.durationMs - a.sentMs) < 400 && st.stats.dtmf === 0,
    'Opus: recorded as a 16 kHz WAV of the call\'s length (not mistaken for telephone-event)', sa ? `${st.codec}, ${ia.sampleRate} Hz, ${ia.durationMs} ms for ${a.sentMs} ms sent, decoded ${st.stats.decoded} samples` : 'no session');
  check(sa && !fs.readdirSync(sa.dir).some((f) => /\.(raw|idx|codec|ogg|pcm)$/.test(f)), 'Opus: the side files are gone once decoded');
  if (sa) {
    // reference: ffmpeg decoding ffmpeg's own Ogg file at 16 kHz
    execFileSync(FFMPEG, ['-nostdin', '-y', '-loglevel', 'error', '-i', ogg, '-f', 's16le', '-ac', '1', '-ar', '16000', path.join(TMP, 'ref.pcm')]);
    const ref = samples(fs.readFileSync(path.join(TMP, 'ref.pcm')));
    const rec = samples(fs.readFileSync(fa).subarray(ia.dataOffset));
    // where the call's first packet landed: its join offset, found from the recording's first sound
    let r0 = 0; while (r0 < rec.length && Math.abs(rec[r0]) < 50) r0++;
    let f0 = 0; while (f0 < ref.length && Math.abs(ref[f0]) < 50) f0++;
    const shift = r0 - f0;
    const aligned = new Float64Array(ref.length);
    for (let i = 0; i < ref.length; i++) aligned[i] = rec[i + shift] || 0;
    const before = correlate(ref, aligned, f0, Math.min(LOST * 320 - f0 - 400, 12000), 400);
    const after = correlate(ref, aligned, (LOST + 3) * 320, 12000, 400);
    let gap = 0;
    for (let i = LOST * 320 + before.lag + 60; i < (LOST + 1) * 320 + before.lag - 60; i++) gap = Math.max(gap, Math.abs(aligned[i]));
    check(before.r > 0.95 && after.r > 0.95 && Math.abs(after.lag - before.lag) <= 2, 'Opus: the recording follows ffmpeg\'s decoding of the same packets, before and after the lost one',
      `correlation ${before.r.toFixed(3)} / ${after.r.toFixed(3)} at ${before.lag} / ${after.lag} samples`);
    check(gap < 2000, 'Opus: the lost packet is a quiet gap at its place', `peak ${gap}`);
  }

  // crash mid-call
  const c = new Source(5501);
  await c.invite('111', ['a=rtpmap:111 opus/48000/2']);
  await c.stream(111, frames.slice(0, 100));
  await sleep(300);
  for (const x of new Set([...L.sessions.values()])) for (const s of x.streams || []) if (s.writer) { s.writer.flush(); s.writer.detach(); try { s.sock.close(); } catch {} }
  L.sessions.clear();
  clearInterval(L.watchdogTimer);
  L.tcp.close();
  for (const s of L.tcpConns) s.destroy();
  c.sock.destroy(); c.rtp.close();
  const L2 = new Srs({ cfg: { ...L.cfg, sipPort: 5502, rtpPortMin: 48150, rtpPortMax: 48189 }, log: quiet });
  await L2.start();
  const rc = sessions(L.cfg.spoolDir).find((x) => x.s.siprecCallId === c.callId);
  const frc = rc && path.join(rc.dir, rc.s.streams[0].file);
  let loud = 0;
  if (frc) { const d = fs.readFileSync(frc).subarray(44); for (let i = 0; i < d.length; i += 2) if (Math.abs(d.readInt16LE(i)) > 200) loud++; }
  check(rc && wav.info(frc).sampleRate === 16000 && loud > 5000 && !fs.existsSync(`${frc}.raw`), 'Opus after a crash: decoded when the logger starts again', rc ? `${loud} samples of sound` : 'not recovered');

  // our own offer
  const offers = [];
  L2.answer({ streams: [{ delayed: true, port: 1234, media: { type: 'audio' } }], sessionId: 1, version: 0, toTag: 'x', transport: 'tcp', timerHeaders: () => [] },
    { headers: new Map(), body: '' }, (s2, r, o) => offers.push(o.body));
  check(/RTP\/AVP 0 8 9 18 111 101/.test(offers[0] || '') && /a=rtpmap:111 opus\/48000\/2/.test(offers[0]), 'delayed offer: the logger offers Opus as well');
  await L2.stop();

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(fails ? `\n${fails} failed` : '\nall passed');
  process.exit(fails ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(2); });
