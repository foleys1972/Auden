#!/usr/bin/env node
'use strict';
/**
 * A PBX, SBC or CUCM node is not refused because of a maintenance flag. That work is done on the
 * source system. The router still places the call, and OPTIONS stays 200 while it can place.
 *
 *   node test/resilience/source-maintenance-test.js
 */
const sip = require('../../common/sip');
const { Router } = require('../../router/lib/router');

const log = { info() {}, warn() {}, error() {}, debug() {} };
let fails = 0;
const check = (ok, label) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`); if (!ok) fails++; };

function router() {
  const r = new Router({ cfg: { cacheFile: 'C:\\no-such-placement-cache.json' }, client: {}, log });
  r.mode = 'active';
  r.conn = () => ({ write() {}, sentInvites: 0 });
  r.view = {
    groups: [{ id: 1, name: 'lab', loggers: [{ id: 7, name: 'logger', address: '127.0.0.1:5060', online: true, maxSessions: 10, activeCalls: 0 }], members: [] }],
    sources: [
      { match: '10.1.1.8', integrationId: 3, groupId: 1, maintenance: true },
      { match: '10.2.2.2', integrationId: 2, groupId: 1, maintenance: false },
    ],
  };
  r.viewAt = Date.now();
  return r;
}

function request(method, from) {
  const text = [
    `${method} sip:rec@127.0.0.1 SIP/2.0`,
    `Via: SIP/2.0/UDP ${from}:5060;branch=z9hG4bK1`,
    `From: <sip:a@${from}>;tag=t1`,
    'To: <sip:rec@127.0.0.1>',
    'Call-ID: maint-1',
    `CSeq: 1 ${method}`,
    'Content-Length: 0',
    '',
    '',
  ].join('\r\n');
  return { text, msg: sip.parseMessage(text) };
}

const r = router();
check(!!r.sourceOf('10.1.1.8'), 'a PBX address is still a known source');

let status = 0;
const pbx = request('INVITE', '10.1.1.8');
r.placeInvite(pbx.text, pbx.msg, { remote: '10.1.1.8' }, (s) => { status = s; });
check(status === 100 && r.stats.placed === 1 && r.stats.refused === 0, 'a new call from that PBX is placed');

let options = '';
const opt = request('OPTIONS', '10.1.1.8');
r.onText(opt.text, { remote: '10.1.1.8', send: (t) => { options = t; } });
check(/^SIP\/2.0 200/.test(options), 'keepalive from that PBX is 200');

options = '';
const optUp = request('OPTIONS', '10.2.2.2');
r.onText(optUp.text, { remote: '10.2.2.2', send: (t) => { options = t; } });
check(/^SIP\/2.0 200/.test(options), 'keepalive from another source is 200');

r.view.sources = [];
r.view.groups[0].members = [{ id: 7, name: 'logger', address: '127.0.0.1:5060', online: true }];
r.failover.calls.set('near', {
  ciscoKey: '1:lab:100-101:SEP1', loggerId: 7, ctx: { remote: '10.1.1.8' },
  src: { match: '10.1.1.8', integrationId: 3, groupId: 1 },
});
const farText = [
  'INVITE sip:rec@127.0.0.1 SIP/2.0', 'Via: SIP/2.0/UDP 10.1.1.8:5060;branch=z9hG4bKfar',
  'From: <sip:1001@cucm;x-farend;x-refci=100;x-farendrefci=101;x-nearendclusterid=lab;x-nearenddevice=SEP1>;tag=far',
  'To: <sip:rec@127.0.0.1>', 'Call-ID: far-leg', 'CSeq: 1 INVITE', 'Content-Length: 0', '', '',
].join('\r\n');
status = 0;
r.placeInvite(farText, sip.parseMessage(farText), { remote: '10.1.1.8' }, (s) => { status = s; });
check(status === 100, 'the second Cisco leg of an existing call follows its original logger after source removal');
status = 0;
const unrelated = farText.replace('x-refci=100', 'x-refci=999');
r.placeInvite(unrelated, sip.parseMessage(unrelated), { remote: '10.1.1.8' }, (s) => { status = s; });
check(status === 403, 'a removed source cannot start an unrelated Cisco call');
status = 0;
r.placeInvite(farText, sip.parseMessage(farText), { remote: '10.1.1.9' }, (s) => { status = s; });
check(status === 403, 'another address cannot join the removed source\'s Cisco call');

function guardedResponse(echo) {
  const guarded = router();
  guarded.view.sources = [{ match: '10.2.2.2', integrationId: 2, groupId: 1, sourceAdmission: 1 }];
  const writes = [];
  const replies = [];
  const connection = { write: (text) => writes.push(text), sentInvites: 0 };
  guarded.conn = () => connection;
  const input = request('INVITE', '10.2.2.2').text.replace('Content-Length:', 'X-Rec-Admission: forged\r\n folded\r\nContent-Length:');
  const msg = sip.parseMessage(input);
  const ctx = { remote: '10.2.2.2', send: (text) => replies.push(sip.parseMessage(text).status) };
  guarded.placeInvite(input, msg, ctx, (code) => replies.push(code));
  const forwarded = sip.parseMessage(writes[0]);
  const headers = sip.headers(forwarded, 'x-rec-admission');
  check(headers.length === 1 && /^[a-f0-9]{32};ip=10\.2\.2\.2$/.test(headers[0]), 'the router replaces a forged admission header');
  const token = headers[0].split(';')[0];
  const answer = sip.buildResponse(forwarded, 200, 'OK', { toTag: 'logger-tag', extra: echo ? [['X-Rec-Admission', token]] : [] });
  guarded.onLoggerText(answer, guarded.view.groups[0].loggers[0], connection);
  return { replies, writes };
}
const missingProof = guardedResponse(false);
check(missingProof.replies.join() === '100,503' && missingProof.writes.some((x) => /^BYE /.test(x)),
  'an unverified legacy logger answer is not forwarded and its dialog is closed');
const validProof = guardedResponse(true);
check(validProof.replies.join() === '100,200', 'a source-checked logger answer is forwarded');

console.log(fails ? `${fails} FAILED` : 'all passed');
process.exit(fails ? 1 : 0);
