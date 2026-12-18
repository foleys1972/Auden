#!/usr/bin/env node
'use strict';
/**
 * G.722 and G.729 recording, in one process with no console:
 *   - the logger chooses the codec by the sender's preference (G.722, G.729, G.711) and declines G.729 Annex B
 *   - G.722 (real speech, encoded with ffmpeg) is recorded as a 16 kHz WAV that matches ffmpeg's own decoding of
 *     the same packets sample for sample; a lost packet is silence at the right place
 *   - G.729 (ffmpeg has no G.729 encoder, so random frames: this checks timing, not sound) is recorded with the
 *     right duration and decoded audio
 *   - a logger that crashes mid-call decodes the left-over frames when it starts again
 *   - the logger's own offer (CUCM delayed offer) includes G.722 and G.729
 *
 *   node test/resilience/codec-test.js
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
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'siprec-codec-'));
const IP = '127.0.0.1';
const quiet = { info() {}, warn() {}, error() {}, debug() {}, child() { return quiet; } };
let fails = 0;
const check = (ok, label, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra !== '' ? ` — ${extra}` : ''}`); if (!ok) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let seed = 11;
const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };

/** A SIPREC source sending one stream with the given payload type and frames, 20 ms apart. */
class Source {
  constructor(port) { this.port = port; this.callId = `${sip.rand(10)}@codec-test`; this.fromTag = sip.newTag(); }
  async invite(offerPayloads, rtpmaps) {
    this.sock = net.connect({ host: IP, port: this.port });
    await new Promise((r) => this.sock.once('connect', r));
    this.waiters = [];
    const framer = new sip.StreamFramer((t) => { const m = sip.parseMessage(t); if (!m.isRequest && m.status >= 200) { const w = this.waiters.shift(); if (w) w(m); } });
    this.sock.on('data', (d) => framer.push(d));
    this.rtp = dgram.createSocket('udp4');
    await new Promise((r) => this.rtp.bind(0, IP, r));
    const sdp = ['v=0', `o=src 1 1 IN IP4 ${IP}`, 's=-', `c=IN IP4 ${IP}`, 't=0 0', `m=audio ${this.rtp.address().port} RTP/AVP ${offerPayloads}`, ...rtpmaps, 'a=label:1', 'a=sendonly', ''].join('\r\n');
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
    let ts = 0;
    const t0 = Date.now();
    for (let i = 0; i < frames.length; i++) {
      const h = Buffer.alloc(12);
      h[0] = 0x80; h[1] = pt; h.writeUInt16BE(i & 0xffff, 2); h.writeUInt32BE(ts, 4); h.writeUInt32BE(0x5151, 8);
      if (!skip.has(i)) this.rtp.send(Buffer.concat([h, frames[i]]), this.remotePort, IP);
      ts += 160;
      await sleep(20);
    }
    this.sentMs = Date.now() - t0; // timers on Windows run slow: the call lasts this long, and the recording with it
  }
  async bye() { const res = new Promise((r) => this.waiters.push(r)); this.send('BYE', 2, '', null); await res; this.sock.destroy(); this.rtp.close(); }
}

const sessions = (dir) => fs.readdirSync(dir).map((d) => path.join(dir, d)).filter((d) => fs.existsSync(path.join(d, 'session.json')))
  .map((d) => ({ dir: d, s: JSON.parse(fs.readFileSync(path.join(d, 'session.json'), 'utf8')) }));
async function waitSession(dir, callId) {
  for (let i = 0; i < 60; i++) { const x = sessions(dir).find((y) => y.s.siprecCallId === callId); if (x) return x; await sleep(200); }
  return null;
}

(async () => {
  const L = new Srs({
    cfg: { sipIp: IP, sipPort: 5201, tcp: true, udp: false, advertiseIp: IP, rtpIp: IP, rtpPortMin: 49000, rtpPortMax: 49039, allowedSbcAddresses: [IP],
      maxSessions: 10, spoolDir: path.join(TMP, 'spool'), rtpTimeoutSec: 30, maxCallSec: 0, recorderId: 401, ffmpegPath: FFMPEG },
    log: quiet,
  });
  await L.start();

  // choice by the sender's preference
  for (const [offer, maps, want] of [
    ['9 0', ['a=rtpmap:9 G722/8000', 'a=rtpmap:0 PCMU/8000'], /RTP\/AVP 9\b[\s\S]*G722\/8000/],
    ['18 0', ['a=rtpmap:18 G729/8000', 'a=rtpmap:0 PCMU/8000'], /RTP\/AVP 18\b[\s\S]*G729\/8000[\s\S]*fmtp:18 annexb=no/],
    ['0 9', ['a=rtpmap:0 PCMU/8000', 'a=rtpmap:9 G722/8000'], /RTP\/AVP 0\b/],
  ]) {
    const s = new Source(5201);
    await s.invite(offer, maps);
    check(want.test(s.answer), `codec choice: offer "${offer}" answered as the sender prefers`, (/m=audio \d+ RTP\/AVP [\d ]+/.exec(s.answer) || [''])[0]);
    await s.bye();
  }

  // G.722: real speech
  const tts = path.join(TMP, 'tts.wav');
  execFileSync('powershell.exe', ['-NoProfile', '-Command', `Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; `
    + `$f = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono); `
    + `$s.SetOutputToWaveFile('${tts}', $f); $s.Speak('Buy fifty million at one point zero eight five two. Done.'); $s.Dispose()`], { timeout: 60000 });
  const g722 = path.join(TMP, 'speech.g722');
  execFileSync(FFMPEG, ['-nostdin', '-y', '-loglevel', 'error', '-i', tts, '-t', '4', '-ar', '16000', '-ac', '1', '-c:a', 'g722', '-f', 'g722', g722]);
  const g722Bytes = fs.readFileSync(g722);
  const frames722 = [];
  for (let o = 0; o + 160 <= g722Bytes.length; o += 160) frames722.push(g722Bytes.subarray(o, o + 160));
  const LOST = 50;
  const a = new Source(5201);
  await a.invite('9', ['a=rtpmap:9 G722/8000']);
  await a.stream(9, frames722, new Set([LOST]));
  await a.bye();
  const sa = await waitSession(L.cfg.spoolDir, a.callId);
  const fa = sa && path.join(sa.dir, sa.s.streams[0].file);
  const ia = fa && wav.info(fa);
  check(sa && ia.sampleRate === 16000 && Math.abs(ia.durationMs - a.sentMs) < 400 && sa.s.streams[0].codec === 'g722', 'G.722: recorded as a 16 kHz WAV of the right length',
    ia ? `${ia.sampleRate} Hz, ${ia.durationMs} ms for ${a.sentMs} ms sent` : 'no session');
  check(sa && !fs.existsSync(`${fa}.raw`) && !fs.existsSync(`${fa}.idx`), 'G.722: the side files are gone once decoded');
  {
    // the encoded audio is kept as it arrived, listed with its hash for the archive
    const orig = sa ? sa.s.streams.filter((x) => x.kind === 'original') : [];
    const base = sa ? sa.s.streams[0].file.replace(/^stream-/, '').replace(/.wav$/, '') : '';
    const kept = sa && fs.existsSync(path.join(sa.dir, `original-${base}.g722`)) ? fs.readFileSync(path.join(sa.dir, `original-${base}.g722`)) : Buffer.alloc(0);
    const sha = (file) => require('crypto').createHash('sha256').update(fs.readFileSync(path.join(sa.dir, file))).digest('hex');
    check(kept.length > 0 && kept.equals(Buffer.concat(frames722.filter((_, i) => i !== LOST))), 'G.722: the frames are kept byte for byte as they arrived', `${kept.length} bytes`);
    check(orig.length === 2 && orig.every((o) => o.sha256 === sha(o.file) && o.bytes === fs.statSync(path.join(sa.dir, o.file)).size) && orig.some((o) => /-index.bin$/.test(o.file)),
      'G.722: the session lists the kept frames and their index, with hashes', orig.map((o) => o.file).join(', '));
    check(sa && sa.s.streams.filter((x) => x.kind !== 'original').length === 1, 'G.722: the audio stream is still listed once');
  }
  if (sa) {
    // reference: ffmpeg decoding the packets that were sent (without the lost one, as the logger had them)
    const sent = Buffer.concat(frames722.filter((_, i) => i !== LOST));
    fs.writeFileSync(path.join(TMP, 'sent.g722'), sent);
    execFileSync(FFMPEG, ['-nostdin', '-y', '-loglevel', 'error', '-f', 'g722', '-i', path.join(TMP, 'sent.g722'), '-f', 's16le', '-ac', '1', '-ar', '16000', path.join(TMP, 'ref.pcm')]);
    const ref = fs.readFileSync(path.join(TMP, 'ref.pcm'));
    const data = fs.readFileSync(fa).subarray(44);
    // where the first packet landed in the WAV: the first non-zero sample of the reference, located in the recording
    const first = sa.s.streams[0].stats.firstPacketMs;
    const startSample = data.length / 2 - frames722.length * 320 >= 0 ? Math.round(((first - sa.s.streams[0].stats.joinMs) / 1000) * 16000) : 0;
    let off = -1;
    for (let k = Math.max(0, startSample - 3200); k < startSample + 3200 && off < 0; k++) {
      if (data.readInt16LE(k * 2) === ref.readInt16LE(0) && data.readInt16LE((k + 1) * 2) === ref.readInt16LE(2) && data.readInt16LE((k + 200) * 2) === ref.readInt16LE(400)) off = k;
    }
    let same = 0;
    for (let i = 0; i < LOST * 320 && off >= 0; i++) if (data.readInt16LE((off + i) * 2) === ref.readInt16LE(i * 2)) same++;
    const gap = off >= 0 ? data.subarray((off + LOST * 320) * 2, (off + LOST * 320 + 320) * 2) : Buffer.alloc(1, 1);
    let after = 0;
    for (let i = 0; i < 2000 && off >= 0; i++) if (data.readInt16LE((off + (LOST + 1) * 320 + i) * 2) === ref.readInt16LE((LOST * 320 + i) * 2)) after++;
    check(off >= 0 && same === LOST * 320, 'G.722: the recording matches ffmpeg\'s decoding of the packets sample for sample', `${same} of ${LOST * 320} samples before the lost packet`);
    check(gap.every((x) => x === 0) && after === 2000, 'G.722: the lost packet is silence at its place, and the audio after it stays aligned', `${after} of 2000 samples after it match`);
  }

  // G.729: random frames (no encoder available): timing and decoding
  const frames729 = Array.from({ length: 150 }, () => Buffer.from(Array.from({ length: 20 }, () => Math.floor(rnd() * 256))));
  const b = new Source(5201);
  await b.invite('18', ['a=rtpmap:18 G729/8000']);
  await b.stream(18, frames729);
  await b.bye();
  const sb = await waitSession(L.cfg.spoolDir, b.callId);
  const fb = sb && path.join(sb.dir, sb.s.streams[0].file);
  const ib = fb && wav.info(fb);
  const db = fb ? fs.readFileSync(fb).subarray(44) : Buffer.alloc(0);
  let nonzero = 0;
  for (let i = 0; i < db.length; i += 2) if (db.readInt16LE(i) !== 0) nonzero++;
  check(sb && ib.sampleRate === 8000 && Math.abs(ib.durationMs - b.sentMs) < 400 && sb.s.streams[0].stats.decoded === 150 * 160 && nonzero > 10000,
    'G.729: an 8 kHz WAV of the right length, every frame decoded into place', sb ? `${ib.durationMs} ms for ${b.sentMs} ms sent, ${sb.s.streams[0].stats.decoded} samples decoded, ${nonzero} non-zero` : 'no session');

  // crash mid-call with G.729: the frames are decoded when the logger starts again
  const c = new Source(5201);
  await c.invite('18', ['a=rtpmap:18 G729/8000']);
  await c.stream(18, frames729.slice(0, 100));
  await sleep(300);
  for (const x of new Set([...L.sessions.values()])) {
    for (const st of x.streams || []) { if (st.writer) { st.writer.flush(); st.writer.detach(); try { st.sock.close(); } catch {} } }
  }
  L.sessions.clear();
  clearInterval(L.watchdogTimer);
  L.tcp.close();
  for (const s of L.tcpConns) s.destroy();
  c.sock.destroy(); c.rtp.close();
  const L2 = new Srs({ cfg: { ...L.cfg, sipPort: 5202, rtpPortMin: 49050, rtpPortMax: 49089 }, log: quiet });
  await L2.start();
  const rc = sessions(L.cfg.spoolDir).find((x) => x.s.siprecCallId === c.callId);
  const frc = rc && path.join(rc.dir, rc.s.streams[0].file);
  let nz = 0;
  if (frc) { const d = fs.readFileSync(frc).subarray(44); for (let i = 0; i < d.length; i += 2) if (d.readInt16LE(i) !== 0) nz++; }
  check(rc && /recovered/.test(rc.s.endReason) && nz > 5000 && !fs.existsSync(`${frc}.raw`), 'G.729 after a crash: decoded when the logger starts again', rc ? `${nz} non-zero samples` : 'not recovered');
  await L2.stop();

  // the logger's own offer (CUCM delayed offer)
  const lines = [];
  L2.answer({ streams: [{ delayed: true, port: 1234, media: { type: 'audio' } }], sessionId: 1, version: 0, toTag: 'x', transport: 'tcp', timerHeaders: () => [] },
    { headers: new Map(), body: '' }, (st, r, o) => lines.push(o.body));
  check(/RTP\/AVP 0 8 9 18 111 101/.test(lines[0] || '') && /G722\/8000/.test(lines[0]) && /fmtp:18 annexb=no/.test(lines[0]), 'delayed offer: the logger offers G.711, G.722 and G.729');

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(fails ? `\n${fails} failed` : '\nall passed');
  process.exit(fails ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(2); });
