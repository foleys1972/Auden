#!/usr/bin/env node
'use strict';
/**
 * SIP over TLS and SRTP, in one process with no console:
 *   - SRTP (recorder/lib/srtp.js): RFC 3711 key derivation test vectors; every suite; sequence wrap; a stream joined
 *     mid-call (unknown rollover counter); tampered packets refused
 *   - a SIPREC call whose audio ffmpeg sends as SRTP (an independent implementation) is recorded sample for sample
 *   - the wrong key: nothing is written, every packet counted as failing authentication
 *   - policy: "require" refuses unencrypted, unsupported-suite and DTLS offers (488); "allow" takes plain RTP
 *   - new keys in a re-INVITE, with packets still in flight on the old key
 *   - CUCM delayed offer with SRTP required: the logger offers SRTP, the key comes in the ACK
 *   - SIP over TLS straight to a logger: its Contact is its TLS address and the BYE arrives over TLS
 *   - source → router over TLS → logger over TLS (certificate checked): the logger tells the source its TLS Contact
 *
 *   node test/resilience/encryption-test.js
 */
const fs = require('fs');
const os = require('os');
const net = require('net');
const tls = require('tls');
const path = require('path');
const dgram = require('dgram');
const crypto = require('crypto');
const { execFileSync, execFile } = require('child_process');
const sip = require('../../common/sip');
const srtp = require('../../recorder/lib/srtp');
const { Srs } = require('../../recorder/lib/srs');
const { Router } = require('../../router/lib/router');

const ROOT = path.join(__dirname, '..', '..');
const FFMPEG = path.join(ROOT, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'siprec-enc-'));
const IP = '127.0.0.1';
const quiet = { info() {}, warn() {}, error() {}, debug() {}, child() { return quiet; } };
let fails = 0;
const check = (ok, label, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra !== '' ? ` — ${extra}` : ''}`); if (!ok) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex = (b) => b.toString('hex').toUpperCase();

/** A SIP user agent over TCP or TLS, sending one INVITE dialog. */
class Ua {
  constructor({ port, transport = 'tcp', ca, from }) {
    Object.assign(this, { port, transport, ca });
    this.callId = `${sip.rand(10)}@enc-test`;
    this.fromTag = sip.newTag();
    this.from = from || `<sip:src@${IP}>`;
    this.cseq = 0;
    this.waiters = [];
  }
  async connect(port = this.port) {
    const sock = this.transport === 'tls'
      ? tls.connect({ host: IP, port, ca: this.ca, minVersion: 'TLSv1.2' })
      : net.connect({ host: IP, port });
    await new Promise((r, j) => { sock.once(this.transport === 'tls' ? 'secureConnect' : 'connect', r); sock.once('error', j); });
    const framer = new sip.StreamFramer((t) => { const m = sip.parseMessage(t); if (!m.isRequest && m.status >= 200) { const w = this.waiters.shift(); if (w) w(m); } });
    sock.on('data', (d) => framer.push(d));
    sock.on('error', () => {});
    if (this.sock) this.sock.destroy();
    this.sock = sock;
    return sock;
  }
  send(method, { body = '', ct = null, uri = `sip:srs@${IP}:${this.port};transport=${this.transport}`, cseq } = {}) {
    if (method !== 'ACK') this.cseq++;
    const lines = [`${method} ${uri} SIP/2.0`, `Via: SIP/2.0/${this.transport.toUpperCase()} ${IP}:${this.sock.localPort};branch=z9hG4bK${sip.rand(8)}`, 'Max-Forwards: 70',
      `From: ${this.from};tag=${this.fromTag}`, `To: <sip:srs@${IP}>${this.toTag ? `;tag=${this.toTag}` : ''}`, `Call-ID: ${this.callId}`, `CSeq: ${cseq || this.cseq} ${method}`,
      `Contact: <sip:src@${IP}:${this.sock.localPort};transport=${this.transport}>`, ...(ct ? [`Content-Type: ${ct}`] : []), `Content-Length: ${Buffer.byteLength(body)}`];
    this.sock.write(`${lines.join('\r\n')}\r\n\r\n${body}`);
  }
  async request(method, opts) {
    const r = new Promise((res) => this.waiters.push(res));
    this.send(method, opts);
    return Promise.race([r, sleep(5000).then(() => null)]);
  }
  async invite(body, ct, opts = {}) {
    const r = await this.request('INVITE', { body, ct, ...opts });
    if (r && r.status < 300) {
      this.toTag = sip.tagOf(sip.header(r, 'to'));
      this.answer = r.body;
      this.contact = sip.header(r, 'contact');
      this.remotePort = Number((/m=audio (\d+)/.exec(r.body) || [])[1]);
    }
    return r;
  }
}

const sdp = (port, proto, pts, extra = []) => ['v=0', `o=src 1 1 IN IP4 ${IP}`, 's=-', `c=IN IP4 ${IP}`, 't=0 0', `m=audio ${port} ${proto} ${pts}`,
  'a=rtpmap:0 PCMU/8000', ...extra, 'a=label:1', 'a=sendonly', ''].join('\r\n');
function siprec(sdpText) {
  const meta = '<?xml version="1.0" encoding="UTF-8"?><recording xmlns="urn:ietf:params:xml:ns:recording:1"><datamode>complete</datamode></recording>';
  return { body: ['--b1', 'Content-Type: application/sdp', '', sdpText, '--b1', 'Content-Type: application/rs-metadata+xml', 'Content-Disposition: recording-session', '', meta, '--b1--', ''].join('\r\n'), ct: 'multipart/mixed;boundary=b1' };
}
const keyOf = (b64, suite = 'AES_CM_128_HMAC_SHA1_80', id = 1) => srtp.parseCrypto({ id, suite, config: `inline:${b64}` });
function rtp(seq, ts, payload, ssrc = 0x1234) {
  const h = Buffer.alloc(12);
  h[0] = 0x80; h[1] = 0; h.writeUInt16BE(seq & 0xffff, 2); h.writeUInt32BE(ts >>> 0, 4); h.writeUInt32BE(ssrc, 8);
  return Buffer.concat([h, payload]);
}
const sessions = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir) : []).map((d) => path.join(dir, d)).filter((d) => fs.existsSync(path.join(d, 'session.json')))
  .map((d) => ({ dir: d, s: JSON.parse(fs.readFileSync(path.join(d, 'session.json'), 'utf8')) }));
async function waitSession(dir, callId) {
  for (let i = 0; i < 60; i++) { const x = sessions(dir).find((y) => y.s.siprecCallId === callId); if (x) return x; await sleep(200); }
  return null;
}
const pcm = (file) => fs.readFileSync(file).subarray(44);

(async () => {
  // ---------- SRTP on its own ----------
  {
    const k = Buffer.from('E1F97A0D3E018BE0D64FA32C06DE4139', 'hex');
    const salt = Buffer.from('0EC675AD498AFEEBB6960B3AABE6', 'hex');
    const su = srtp.SUITES.AES_CM_128_HMAC_SHA1_80;
    check(hex(srtp.derive(su, k, salt, 0, 16)) === 'C61E7A93744F39EE10734AFE3FF7A087' && hex(srtp.derive(su, k, salt, 2, 14)) === '30CBBC08863D8C85D49DB34A9AE1'
      && hex(srtp.derive(su, k, salt, 1, 20)) === 'CEBE321F6FF7716B6FD4AB49AF256A156D38BAA4', 'SRTP key derivation matches the RFC 3711 test vectors');
  }
  for (const suite of Object.keys(srtp.SUITES)) {
    const c = keyOf(crypto.randomBytes(srtp.SUITES[suite].keyLen + 14).toString('base64'), suite);
    const tx = new srtp.SrtpSender(c);
    const rx = new srtp.SrtpReceiver(c);
    let ok = 0;
    // sequence numbers wrapping past 65535, plus a packet with a CSRC and a header extension
    for (let i = 0; i < 40; i++) {
      const seq = (65520 + i) & 0xffff;
      const roc = 65520 + i > 65535 ? 1 : 0;
      const pay = crypto.randomBytes(160);
      const out = rx.unprotect(tx.protect(rtp(seq, i * 160, pay), roc));
      if (out && out.subarray(12).equals(pay)) ok++;
    }
    const ext = Buffer.concat([Buffer.from([0x91, 0x00, 0x00, 0x30, 0, 0, 0x1f, 0x40, 0, 0, 0x12, 0x34, 0, 0, 0, 9, 0xbe, 0xde, 0, 1, 1, 2, 3, 4]), Buffer.from('payload!')]);
    ext.writeUInt16BE(65520 + 40 - 65536, 2);
    const e = rx.unprotect(tx.protect(ext, 1));
    check(ok === 40 && e && e.equals(ext), `SRTP ${suite}: every packet decrypts, across the sequence wrap and with CSRC and header extension`, `${ok}/40`);
  }
  {
    const c = keyOf(crypto.randomBytes(30).toString('base64'));
    const tx = new srtp.SrtpSender(c);
    const rx = new srtp.SrtpReceiver(c);
    const late = rx.unprotect(tx.protect(rtp(1000, 0, Buffer.alloc(160, 7)), 3)); // the sender's ROC is 3: joined 3 wraps (≈65 min) in
    const next = rx.unprotect(tx.protect(rtp(1001, 160, Buffer.alloc(160, 8)), 3));
    const bad = tx.protect(rtp(1002, 320, Buffer.alloc(160, 9)), 3);
    bad[30] ^= 1;
    const tampered = rx.unprotect(bad);
    check(late && next && rx.rocFound === 3, 'SRTP joined mid-call: the rollover counter is found and the stream decrypts');
    check(tampered === null && rx.lastError === 'auth', 'SRTP: a tampered packet fails authentication and is refused');
    const mki = srtp.parseCrypto({ id: 1, suite: 'AES_CM_128_HMAC_SHA1_80', config: `inline:${crypto.randomBytes(30).toString('base64')}|2^20|1:4` });
    check(mki && mki.mkiLen === 4 && srtp.parseCrypto({ id: 1, suite: 'AEAD_AES_256_GCM', config: 'inline:abc' }) === null, 'SDES key parameters: lifetime and MKI read; unsupported suites ignored');
  }

  // ---------- a logger with SIP over TLS ----------
  const cert = path.join(TMP, 'cert.pem');
  const key = path.join(TMP, 'key.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '2', '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' });
  const ca = fs.readFileSync(cert);
  const mk = (n, extra = {}) => new Srs({
    cfg: { sipIp: IP, sipPort: 5300 + n * 10, tcp: true, udp: false, advertiseIp: IP, rtpIp: IP, rtpPortMin: 49100 + n * 100, rtpPortMax: 49199 + n * 100, allowedSbcAddresses: [IP],
      maxSessions: 20, spoolDir: path.join(TMP, `spool-${n}`), rtpTimeoutSec: 30, maxCallSec: 0, recorderId: 500 + n, ffmpegPath: FFMPEG, tlsPort: 5301 + n * 10, tlsCert: cert, tlsKey: key, ...extra },
    log: quiet,
  });
  const L = mk(0);
  await L.start();

  // ffmpeg sends SRTP: an independent implementation
  const tts = path.join(TMP, 'tts.wav');
  execFileSync('powershell.exe', ['-NoProfile', '-Command', `Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; `
    + `$f = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(8000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono); `
    + `$s.SetOutputToWaveFile('${tts}', $f); $s.Speak('Sell twenty five million cable at one two seven four. Confirmed.'); $s.Dispose()`], { timeout: 60000 });
  {
    const b64 = crypto.randomBytes(30).toString('base64');
    const ua = new Ua({ port: L.cfg.sipPort });
    await ua.connect();
    const r = await ua.invite(...Object.values(siprec(sdp(40000, 'RTP/SAVP', '0', [`a=crypto:1 AES_CM_128_HMAC_SHA1_80 inline:${b64}|2^31`]))));
    const ans = (r && r.body) || '';
    const ourKey = (/a=crypto:1 AES_CM_128_HMAC_SHA1_80 inline:(\S+)/.exec(ans) || [])[1];
    check(r && r.status === 200 && /m=audio \d+ RTP\/SAVP 0/.test(ans) && ourKey && ourKey !== b64, 'SRTP offer: answered RTP/SAVP with the same suite and a key of the logger\'s own');
    ua.send('ACK', { cseq: ua.cseq });
    await new Promise((res) => execFile(FFMPEG, ['-nostdin', '-loglevel', 'error', '-re', '-i', tts, '-t', '4', '-ar', '8000', '-ac', '1', '-c:a', 'pcm_mulaw', '-f', 'rtp',
      '-srtp_out_suite', 'AES_CM_128_HMAC_SHA1_80', '-srtp_out_params', b64, `srtp://${IP}:${ua.remotePort}?pkt_size=182`], () => res()));
    await sleep(300);
    await ua.request('BYE');
    const x = await waitSession(L.cfg.spoolDir, ua.callId);
    const st = x && x.s.streams[0].stats;
    // reference: the same audio through ffmpeg's µ-law and back
    execFileSync(FFMPEG, ['-nostdin', '-y', '-loglevel', 'error', '-i', tts, '-t', '4', '-ar', '8000', '-ac', '1', '-c:a', 'pcm_mulaw', '-f', 'mulaw', path.join(TMP, 'ref.ul')]);
    execFileSync(FFMPEG, ['-nostdin', '-y', '-loglevel', 'error', '-f', 'mulaw', '-ar', '8000', '-ac', '1', '-i', path.join(TMP, 'ref.ul'), '-f', 's16le', path.join(TMP, 'ref.pcm')]);
    const ref = fs.readFileSync(path.join(TMP, 'ref.pcm'));
    const data = x ? pcm(path.join(x.dir, x.s.streams[0].file)) : Buffer.alloc(0);
    // where the audio landed: the first loud stretch of the reference, found in the recording
    let k0 = 0;
    while (k0 < ref.length / 2 - 400 && Math.abs(ref.readInt16LE(k0 * 2)) < 2000) k0++;
    let off = -1;
    for (let k = 0; k + 400 < data.length / 2 && off < 0; k++) {
      let same = true;
      for (let j = 0; j < 400 && same; j += 7) same = data.readInt16LE((k + j) * 2) === ref.readInt16LE((k0 + j) * 2);
      if (same) off = k - k0;
    }
    let match = 0;
    const n = Math.min(16000, ref.length / 2);
    for (let i = 0; i < n && off >= 0; i++) if (data.readInt16LE((off + i) * 2) === ref.readInt16LE(i * 2)) match++;
    check(st && st.srtp && st.srtp.decrypted > 100 && st.srtp.authFailed === 0 && st.srtp.suite === 'AES_CM_128_HMAC_SHA1_80',
      'SRTP from ffmpeg: every packet authenticated and decrypted', st && st.srtp ? JSON.stringify(st.srtp) : 'no stats');
    check(off >= 0 && match === n, 'SRTP from ffmpeg: the recording is the audio sent, sample for sample', `${match} of ${n} samples`);
  }

  // the wrong key: nothing reaches the recording
  {
    const ua = new Ua({ port: L.cfg.sipPort });
    await ua.connect();
    await ua.invite(...Object.values(siprec(sdp(40002, 'RTP/SAVP', '0', [`a=crypto:1 AES_CM_128_HMAC_SHA1_80 inline:${crypto.randomBytes(30).toString('base64')}`]))));
    ua.send('ACK', { cseq: ua.cseq });
    const tx = new srtp.SrtpSender(keyOf(crypto.randomBytes(30).toString('base64')));
    const s = dgram.createSocket('udp4');
    for (let i = 0; i < 50; i++) { s.send(tx.protect(rtp(i, i * 160, Buffer.alloc(160, 0x55))), ua.remotePort, IP); await sleep(20); }
    s.close();
    await ua.request('BYE');
    const x = await waitSession(L.cfg.spoolDir, ua.callId);
    const st = x && x.s.streams[0].stats;
    check(st && st.received === 0 && st.srtp.authFailed === 50 && st.srtp.decrypted === 0, 'SRTP with the wrong key: every packet refused and counted, nothing recorded', st ? JSON.stringify(st.srtp) : '');
  }

  // new keys in a re-INVITE
  {
    const k1 = crypto.randomBytes(30).toString('base64');
    const k2 = crypto.randomBytes(30).toString('base64');
    const ua = new Ua({ port: L.cfg.sipPort });
    await ua.connect();
    await ua.invite(...Object.values(siprec(sdp(40004, 'RTP/SAVP', '0', [`a=crypto:1 AES_CM_128_HMAC_SHA1_80 inline:${k1}`]))));
    ua.send('ACK', { cseq: ua.cseq });
    const s = dgram.createSocket('udp4');
    const t1 = new srtp.SrtpSender(keyOf(k1));
    const t2 = new srtp.SrtpSender(keyOf(k2));
    for (let i = 0; i < 30; i++) { s.send(t1.protect(rtp(i, i * 160, Buffer.alloc(160, 0x55))), ua.remotePort, IP); await sleep(20); }
    const re = await ua.invite(...Object.values(siprec(sdp(40004, 'RTP/SAVP', '0', [`a=crypto:1 AES_CM_128_HMAC_SHA1_80 inline:${k2}`]))));
    ua.send('ACK', { cseq: ua.cseq });
    s.send(t1.protect(rtp(30, 30 * 160, Buffer.alloc(160, 0x55))), ua.remotePort, IP); // still in flight on the old key
    for (let i = 31; i < 60; i++) { s.send(t2.protect(rtp(i, i * 160, Buffer.alloc(160, 0x55))), ua.remotePort, IP); await sleep(20); }
    s.close();
    await ua.request('BYE');
    const x = await waitSession(L.cfg.spoolDir, ua.callId);
    const st = x && x.s.streams[0].stats;
    check(re && re.status === 200 && st && st.srtp.decrypted === 60 && st.srtp.authFailed === 0 && st.srtp.rekeys === 1 && st.received === 60,
      'SRTP re-keyed in a re-INVITE: old and new keys both decrypt, nothing lost', st ? JSON.stringify(st.srtp) : '');
  }

  // SIP over TLS straight to the logger
  {
    const ua = new Ua({ port: L.cfg.tlsPort, transport: 'tls', ca });
    await ua.connect();
    const r = await ua.invite(...Object.values(siprec(sdp(40006, 'RTP/AVP', '0'))));
    check(r && r.status === 200 && new RegExp(`:${L.cfg.tlsPort};transport=tls`).test(ua.contact || ''), 'SIP over TLS: the call is answered and the logger\'s Contact is its TLS address', ua.contact);
    ua.send('ACK', { cseq: ua.cseq });
    await ua.connect(L.cfg.tlsPort); // the BYE on a new TLS connection to the Contact
    const bye = await ua.request('BYE', { uri: sip.uriOf(ua.contact) });
    const x = await waitSession(L.cfg.spoolDir, ua.callId);
    check(bye && bye.status === 200 && x && x.s.endReason === 'bye', 'SIP over TLS: the BYE arrives over TLS and closes the recording');
    const plain = new Ua({ port: L.cfg.sipPort });
    await plain.connect();
    await plain.invite(...Object.values(siprec(sdp(40008, 'RTP/AVP', '0'))));
    check(/transport=tcp/.test(plain.contact || ''), 'a source on plain TCP still gets the logger\'s TCP Contact', plain.contact);
    plain.send('ACK', { cseq: plain.cseq });
    await plain.request('BYE');
  }

  // policy: SRTP required
  {
    const R = mk(1, { srtp: 'require' });
    await R.start();
    const try1 = async (sdpText) => { const ua = new Ua({ port: R.cfg.sipPort }); await ua.connect(); const r = await ua.invite(...Object.values(siprec(sdpText))); if (r && r.status === 200) { ua.send('ACK', { cseq: ua.cseq }); await ua.request('BYE'); } ua.sock.destroy(); return r && r.status; };
    const plain = await try1(sdp(40010, 'RTP/AVP', '0'));
    const gcm = await try1(sdp(40012, 'RTP/SAVP', '0', [`a=crypto:1 AEAD_AES_256_GCM inline:${crypto.randomBytes(44).toString('base64')}`]));
    const dtls = await try1(sdp(40014, 'UDP/TLS/RTP/SAVP', '0', ['a=fingerprint:sha-256 AA:BB', 'a=setup:actpass']));
    const ok256 = await try1(sdp(40016, 'RTP/SAVP', '0', [`a=crypto:1 AES_256_CM_HMAC_SHA1_80 inline:${crypto.randomBytes(46).toString('base64')}`]));
    check(plain === 488 && gcm === 488 && dtls === 488 && ok256 === 200, 'SRTP required: plain RTP, an unsupported suite and DTLS refused (488); AES-256 SDES accepted', `${plain} ${gcm} ${dtls} ${ok256}`);
    const allow = await (async () => { const ua = new Ua({ port: L.cfg.sipPort }); await ua.connect(); const r = await ua.invite(...Object.values(siprec(sdp(40018, 'RTP/AVP', '0')))); ua.send('ACK', { cseq: ua.cseq }); await ua.request('BYE'); return r && r.status; })();
    check(allow === 200, 'SRTP allowed (the default): plain RTP is still recorded');

    // CUCM delayed offer with SRTP required: the logger offers SRTP and the key comes in the ACK
    const from = `<sip:1001@${IP};x-nearend;x-refci=777001;x-nearendclusterid=lab;x-nearenddevice=SEP001;x-nearendaddr=1001;x-farendrefci=777002;x-farenddevice=SEP002;x-farendaddr=1002>`;
    const ua = new Ua({ port: R.cfg.sipPort, from });
    await ua.connect();
    const r = await ua.invite('', null);
    const offer = (r && r.body) || '';
    check(r && r.status === 200 && /m=audio \d+ RTP\/SAVP 0 8 9 18 111 101/.test(offer) && (offer.match(/a=crypto:/g) || []).length === 2, 'delayed offer with SRTP required: the logger offers RTP/SAVP with its keys');
    const kc = crypto.randomBytes(30).toString('base64');
    ua.send('ACK', { cseq: ua.cseq, body: sdp(40020, 'RTP/SAVP', '0', [`a=crypto:1 AES_CM_128_HMAC_SHA1_80 inline:${kc}`]), ct: 'application/sdp' });
    await sleep(100);
    const s = dgram.createSocket('udp4');
    const tx = new srtp.SrtpSender(keyOf(kc));
    for (let i = 0; i < 40; i++) { s.send(tx.protect(rtp(i, i * 160, Buffer.alloc(160, 0x33))), ua.remotePort, IP); await sleep(20); }
    s.close();
    await ua.request('BYE');
    let x = null;
    for (let i = 0; i < 60 && !x; i++) { x = sessions(R.cfg.spoolDir).find((y) => y.s.source === 'cisco-bib' || (y.s.cisco && y.s.cisco.refci === '777001')); if (!x) await sleep(200); }
    const st = x && x.s.streams[0].stats;
    check(st && st.srtp && st.srtp.decrypted === 40 && st.received === 40, 'delayed offer: the sender\'s key from the ACK decrypts its audio', st ? JSON.stringify(st.srtp || null) : 'no session');
    await R.stop();
  }

  // source → router (TLS) → logger (TLS, certificate checked)
  {
    const client = {
      placement: async () => ({
        generatedAt: new Date().toISOString(),
        groups: [{ id: 1, name: 'g', redundancy: 'n_plus_1', loggers: [{ id: 500, name: 'L', address: `${IP}:${L.cfg.sipPort}`, activeCalls: 0, maxSessions: 20, statusAgeMs: 0 }],
          members: [{ id: 500, name: 'L', address: `${IP}:${L.cfg.sipPort}`, mode: 'active' }] }],
        sources: [{ match: IP, integrationId: 1, groupId: 1 }],
      }),
      liveCalls: async () => ({ calls: [] }),
    };
    const router = new Router({ cfg: { sipIp: IP, sipPort: 5390, advertiseIp: IP, cacheFile: path.join(TMP, 'r.json'), tlsPort: 5391, tlsCert: cert, tlsKey: key, loggerTlsPort: L.cfg.tlsPort, tlsCa: cert }, client, log: quiet });
    await router.start();
    const ua = new Ua({ port: 5391, transport: 'tls', ca });
    await ua.connect();
    const r = await ua.invite(...Object.values(siprec(sdp(40022, 'RTP/AVP', '0'))));
    const toLogger = [...L.tcpConns].some((c) => c.encrypted && c.remotePort !== ua.sock.localPort);
    check(r && r.status === 200 && new RegExp(`:${L.cfg.tlsPort};transport=tls`).test(ua.contact || ''), 'through a router over TLS: answered, and the source is given the logger\'s TLS Contact', ua.contact);
    check(toLogger, 'the router reached the logger over TLS (certificate checked against tlsCa)');
    ua.send('ACK', { cseq: ua.cseq, uri: sip.uriOf(ua.contact) });
    await ua.connect(L.cfg.tlsPort);
    const bye = await ua.request('BYE', { uri: sip.uriOf(ua.contact) });
    check(bye && bye.status === 200, 'the BYE goes straight to the logger over TLS');
    router.stop();
  }

  await L.stop();
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(fails ? `\n${fails} failed` : '\nall passed');
  process.exit(fails ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(2); });
