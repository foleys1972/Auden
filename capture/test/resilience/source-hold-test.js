#!/usr/bin/env node
'use strict';
/**
 * Source latch, hold alignment, and in-dialog SIP checks:
 *   - a header-only or unknown-PT packet does not steal the RTP latch
 *   - packets from an address other than the SDP c= are dropped; a re-INVITE with a new c= re-latches (SBC HA)
 *   - a frozen RTP timestamp during hold is filled from wall-clock time, so the two sides stay aligned
 *   - BYE / re-INVITE with the wrong tags or from an address that is not allowed are rejected; the call stays up
 *
 *   node test/resilience/source-hold-test.js
 */
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const sip = require('../../common/sip');
const { StreamWriter } = require('../../recorder/lib/stream-writer');
const { Srs } = require('../../recorder/lib/srs');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'siprec-source-'));
const IP = '127.0.0.1';
const quiet = { info() {}, warn() {}, error() {}, debug() {}, child() { return quiet; } };
let fails = 0;
const check = (ok, label, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra !== '' ? ` — ${extra}` : ''}`); if (!ok) fails++; };
const frame = Buffer.alloc(160, 0x00);
const rinfo = (address, port = 40000) => ({ address, port });

function rtp(pt, seq, ts, payload, ssrc = 0x1234) {
  const b = Buffer.alloc(12 + payload.length);
  b[0] = 0x80; b[1] = pt;
  b.writeUInt16BE(seq & 0xffff, 2); b.writeUInt32BE(ts >>> 0, 4); b.writeUInt32BE(ssrc, 8);
  payload.copy(b, 12);
  return b;
}

function latch() {
  const w = new StreamWriter({ file: path.join(TMP, 'latch.wav'), sessionStart: Date.now() + 60000, expectFrom: '10.1.1.1' });
  const headerOnly = Buffer.alloc(12); headerOnly[0] = 0x80;
  w.onPacket(headerOnly, rinfo('10.1.1.1', 9));
  check(w.source === null && w.stats.received === 0, 'a header-only packet does not latch the source');
  w.onPacket(rtp(99, 1, 0, frame), rinfo('10.1.1.1', 9)); // unknown payload type
  check(w.source === null && w.stats.received === 0, 'an unknown payload type does not latch the source');
  w.onPacket(rtp(0, 1, 0, frame), rinfo('8.8.8.8', 9));
  check(w.stats.foreign >= 1 && w.source === null, 'audio from an address other than the SDP connection is dropped');
  w.onPacket(rtp(0, 1, 0, frame), rinfo('10.1.1.1', 40000));
  check(w.source === '10.1.1.1:40000' && w.stats.received === 1, 'the first valid audio packet from the SDP address latches');
  w.onPacket(rtp(0, 2, 160, frame), rinfo('10.1.1.2', 40000));
  check(w.stats.foreign >= 2 && w.stats.received === 1, 'a packet from a different address after latch is foreign');
  w.expect('10.1.1.2');
  check(w.source === null, 'a new SDP connection IP (SBC failover) clears the latch');
  w.onPacket(rtp(0, 3, 320, frame), rinfo('10.1.1.2', 50000));
  check(w.source === '10.1.1.2:50000' && w.stats.received === 2, 'audio from the new address is recorded');
  w.close();
}

function hold() {
  const w = new StreamWriter({ file: path.join(TMP, 'hold.wav'), sessionStart: Date.now() + 60000 });
  w.onPacket(rtp(0, 1, 0, frame), rinfo(IP));
  const t0 = w.lastPlacedAt;
  w.place({ ts: 0, payload: frame, codec: w.codec, at: t0 + 5000 }); // same RTP timestamp 5 s later (clock frozen on hold)
  const r = w.close();
  check(r.durationMs >= 4900 && r.durationMs <= 5300, 'hold is filled from wall-clock time, not a frozen RTP timestamp', `${r.durationMs} ms`);
  check(w.stats.silenceFilledMs >= 4800, 'the hold gap is counted as filled silence', `${w.stats.silenceFilledMs} ms`);
}

async function dialog() {
  const port = 5210;
  const spoolDir = path.join(TMP, 'spool');
  const L = new Srs({
    cfg: {
      sipIp: IP, sipPort: port, tcp: true, udp: false, advertiseIp: IP, rtpIp: IP,
      rtpPortMin: 49100, rtpPortMax: 49119, allowedSbcAddresses: [IP], maxSessions: 4,
      spoolDir, rtpTimeoutSec: 0, maxCallSec: 0, recorderId: 501,
    },
    log: quiet,
  });
  await L.start();
  const fromTag = sip.newTag();
  const callId = `${sip.rand(10)}@source-hold`;
  const sock = net.connect({ host: IP, port });
  await new Promise((r, j) => { sock.once('connect', r); sock.once('error', j); });
  const replies = [];
  const framer = new sip.StreamFramer((t) => { const m = sip.parseMessage(t); if (!m.isRequest && m.status >= 200) replies.push(m); });
  sock.on('data', (d) => framer.push(d));
  const send = (method, extra = {}) => {
    const to = extra.toTag ? `;tag=${extra.toTag}` : '';
    const sdp = ['v=0', `o=src 1 1 IN IP4 ${IP}`, 's=-', `c=IN IP4 ${IP}`, 't=0 0', 'm=audio 40000 RTP/AVP 0', 'a=rtpmap:0 PCMU/8000', 'a=label:1', 'a=sendonly', ''].join('\r\n');
    const meta = '<?xml version="1.0"?><recording xmlns="urn:ietf:params:xml:ns:recording:1"><datamode>complete</datamode></recording>';
    const body = method === 'INVITE'
      ? ['--b1', 'Content-Type: application/sdp', '', sdp, '--b1', 'Content-Type: application/rs-metadata+xml', 'Content-Disposition: recording-session', '', meta, '--b1--', ''].join('\r\n')
      : '';
    const ct = method === 'INVITE' ? 'multipart/mixed;boundary=b1' : null;
    const lines = [
      `${method} sip:srs@${IP}:${port};transport=tcp SIP/2.0`, `Via: SIP/2.0/TCP ${IP};branch=z9hG4bK${sip.rand(8)}`, 'Max-Forwards: 70',
      `From: <sip:src@${IP}>;tag=${extra.fromTag || fromTag}`, `To: <sip:srs@${IP}>${to}`, `Call-ID: ${callId}`, `CSeq: ${extra.cseq || 1} ${method}`,
      `Contact: <sip:src@${IP};transport=tcp>`, ...(ct ? [`Content-Type: ${ct}`] : []), `Content-Length: ${Buffer.byteLength(body)}`,
    ];
    sock.write(`${lines.join('\r\n')}\r\n\r\n${body}`);
  };
  const wait = async (n = 1) => {
    for (let i = 0; i < 50 && replies.length < n; i++) await new Promise((r) => setTimeout(r, 20));
    return replies[replies.length - 1];
  };

  send('INVITE');
  const inv = await wait(1);
  const toTag = sip.tagOf(sip.header(inv, 'to'));
  check(inv && inv.status === 200 && toTag && L.sessions.size === 1, 'INVITE is accepted from the allowed address');
  send('ACK', { toTag, cseq: 1 });

  const byeWrongTag = [
    `BYE sip:srs@${IP}:${port};transport=tcp SIP/2.0`, `Via: SIP/2.0/TCP ${IP};branch=z9hG4bK${sip.rand(8)}`, 'Max-Forwards: 70',
    `From: <sip:src@${IP}>;tag=${fromTag}`, `To: <sip:srs@${IP}>;tag=not-this-dialog`, `Call-ID: ${callId}`, 'CSeq: 2 BYE',
    'Content-Length: 0', '', '',
  ].join('\r\n');
  const byeReplies = [];
  L.onText(byeWrongTag, { remote: IP, transport: 'tcp', send: (t) => byeReplies.push(sip.parseMessage(t)) });
  check(byeReplies[0] && byeReplies[0].status === 481 && L.sessions.size === 1, 'BYE with the wrong To-tag is 481 and the call stays up');

  const byeForeign = [
    `BYE sip:srs@${IP}:${port};transport=tcp SIP/2.0`, `Via: SIP/2.0/TCP ${IP};branch=z9hG4bK${sip.rand(8)}`, 'Max-Forwards: 70',
    `From: <sip:src@${IP}>;tag=${fromTag}`, `To: <sip:srs@${IP}>;tag=${toTag}`, `Call-ID: ${callId}`, 'CSeq: 3 BYE',
    'Content-Length: 0', '', '',
  ].join('\r\n');
  const foreignReplies = [];
  L.onText(byeForeign, { remote: '8.8.8.8', transport: 'tcp', send: (t) => foreignReplies.push(sip.parseMessage(t)) });
  check(foreignReplies[0] && foreignReplies[0].status === 403 && L.sessions.size === 1, 'BYE from an address that is not allowed is 403 and the call stays up');

  send('BYE', { toTag, cseq: 4 });
  const bye = await wait(2);
  check(bye && bye.status === 200 && L.sessions.size === 0, 'BYE with the right tags from the allowed address ends the call');
  sock.destroy();
  await L.stop();
}

(async () => {
  try {
    latch();
    hold();
    await dialog();
  } catch (err) {
    console.log(`FAIL  unexpected error — ${err.stack}`);
    fails++;
  } finally {
    fs.rmSync(TMP, { recursive: true, force: true });
  }
  console.log(fails ? `\n${fails} check(s) failed` : '\nall checks passed');
  process.exit(fails ? 1 : 0);
})();
