#!/usr/bin/env node
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sip = require('../../common/sip');
const { Srs } = require('../../recorder/lib/srs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'siprec-source-media-'));
const errors = [];
const log = { info() {}, warn() {}, error(...args) { errors.push(args); }, debug() {} };
const srs = new Srs({ cfg: {
  spoolDir: tmp, allowedSbcAddresses: ['127.0.0.1'], rtpPortMin: 50000, rtpPortMax: 50007, maxSessions: 1,
}, log });
const sdp = (ip) => ['v=0', `o=source 1 1 IN IP4 ${ip}`, 's=-', `c=IN IP4 ${ip}`, 't=0 0',
  'm=audio 40000 RTP/AVP 0', 'a=rtpmap:0 PCMU/8000', 'a=sendonly', ''].join('\r\n');
const message = (from, contentType, body) => sip.parseMessage([
  'INVITE sip:rec@127.0.0.1 SIP/2.0', 'Via: SIP/2.0/TCP 127.0.0.1;branch=z9hG4bKmedia',
  `From: ${from};tag=a`, 'To: <sip:rec@127.0.0.1>', 'Call-ID: media-test', 'CSeq: 1 INVITE',
  `Content-Type: ${contentType}`, `Content-Length: ${Buffer.byteLength(body)}`, '', body,
].join('\r\n'));

(async () => {
  try {
    const body = ['--b', 'Content-Type: application/sdp', '', sdp('127.0.0.2'), '--b--', ''].join('\r\n');
    const request = message('<sip:source@example>', 'multipart/mixed;boundary=b', body);
    request.sourceAdmission = 'a'.repeat(32);
    const replies = [];
    await srs.invite(request, { remote: '127.0.0.1', transport: 'tcp' }, (code) => replies.push(code));
    assert.deepStrictEqual(replies, [100, 503], 'a guarded SIPREC offer with unauthorized media is refused');
    assert.strictEqual(srs.sessions.size, 0);

    const cisco = message('<sip:1001@cucm;x-nearend;x-refci=100;x-farendrefci=101;x-nearendclusterid=lab;x-nearenddevice=SEP1>',
      'application/sdp', sdp('127.0.0.2'));
    cisco.sourceAdmission = 'b'.repeat(32);
    const ciscoReplies = [];
    await srs.invite(cisco, { remote: '127.0.0.1', transport: 'tcp' }, (code) => ciscoReplies.push(code));
    assert.deepStrictEqual(ciscoReplies, [100, 503], 'a guarded Cisco early offer with unauthorized media is refused');

    let packets = 0;
    const stream = { delayed: true, payload: null, writer: { stats: { foreign: 0 }, map() {}, expect() {}, onPacket() { packets++; } } };
    const session = { key: 'delayed', sourceAdmission: 'c'.repeat(32), sourceAccess: srs.sourceAccess(), streams: [stream] };
    const answer = message('<sip:source@example>', 'application/sdp', sdp('127.0.0.2'));
    srs.ackAnswer(session, answer);
    assert.ok(errors.some((e) => String(e[1]).includes('delayed-offer media address is not allowed')),
      'an unauthorized delayed-offer answer is reported after the call has been answered');
    srs.rx(stream)(Buffer.alloc(12), { address: '127.0.0.2', port: 40000 });
    assert.strictEqual(packets, 0);
    assert.strictEqual(stream.writer.stats.foreign, 1, 'unauthorized delayed-offer audio is rejected');
    console.log('source media checks passed');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})().catch((err) => { console.error(err); process.exitCode = 1; });
