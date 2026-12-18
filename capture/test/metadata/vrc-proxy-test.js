#!/usr/bin/env node
'use strict';
/**
 * A recording router accepts an IPTrade control session and forwards it to a logger at its site.
 * The audio ports in the reply are the logger's. Draining the router, or the logger, closes the turret.
 *
 *   node test/metadata/vrc-proxy-test.js
 */
const dgram = require('dgram');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const xml2js = require('xml2js');
const protocol = require('../../vrc/lib/protocol');
const { Engine } = require('../../vrc/lib/engine');
const { VrcProxy } = require('../../router/lib/vrc-proxy');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'siprec-vrc-proxy-'));
const quiet = { info() {}, warn() {}, error() {}, debug() {} };
let fails = 0;
const check = (ok, label, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra !== '' ? ` — ${extra}` : ''}`); if (!ok) fails++; };

const hello = (stid) => `<?xml version="1.0" encoding="utf-8"?>
<VRCOMMAND ID="hello" TRANSID="1">
 <SRC><STID>${stid}</STID><SUID>jsmith</SUID></SRC>
 <CLIENTTYPE>TPO</CLIENTTYPE>
 <CHANNELS><CHAN><CHANID>0</CHANID><DEVICES>HS1</DEVICES></CHAN></CHANNELS>
 <MODE>SEPARATED</MODE>
</VRCOMMAND>`;

function connect(port) {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1', () => resolve(s));
    s.once('error', reject);
  });
}

function readFrame(socket) {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => { socket.off('data', on); reject(new Error('no reply')); }, 2000);
    const on = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const got = protocol.take(buf);
      if (got.error) { clearTimeout(timer); socket.off('data', on); reject(new Error(got.error)); return; }
      if (got.messages.length) { clearTimeout(timer); socket.off('data', on); resolve(got.messages[0]); }
      buf = got.rest;
    };
    socket.on('data', on);
  });
}

function engine(range, port) {
  const eng = new Engine({
    bindings: [{ port, integrationId: 7, allowed: [], keepAliveMs: 0, maxStations: 4, maxCalls: 4 }],
    advertiseIp: '127.0.0.1', listenIp: '127.0.0.1', rtpIp: '127.0.0.1',
    rtpPortMin: range[0], rtpPortMax: range[1], spoolDir: TMP, allowAny: true, log: quiet,
  });
  eng.routerPeers = ['127.0.0.1'];
  return eng;
}

function view(aPort, bPort, acceptPort, aMode = 'active') {
  return {
    orgUnitId: 1,
    groups: [{
      vrcLoggers: [
        { id: 11, name: 'dc1', address: `127.0.0.1:${aPort}`, acceptPort, orgUnitId: 1, activeCalls: 0, maxSessions: 10, online: true, mode: aMode },
        { id: 12, name: 'dc2', address: `127.0.0.1:${bPort}`, acceptPort, orgUnitId: 2, activeCalls: 0, maxSessions: 10, online: true, mode: 'active' },
      ],
    }],
  };
}

async function main() {
  const a = engine([48100, 48140], 0);
  const b = engine([48200, 48240], 0);
  await a.start();
  await b.start();
  const aPort = a.servers[0].address().port;
  const bPort = b.servers[0].address().port;
  const acceptPort = 47980;
  const proxy = new VrcProxy({ listenIp: '127.0.0.1', advertiseIp: '127.0.0.1', sipPort: 5070, log: quiet });
  await proxy.setView(view(aPort, bPort, acceptPort));
  check(proxy.servers.has(acceptPort), 'the router answers the turret control port');

  const turret = await connect(acceptPort);
  turret.write(protocol.frame(hello('D-via')));
  const doc = await xml2js.parseStringPromise((await readFrame(turret)).toString('utf8'), { explicitArray: false });
  const inPort = Number(doc.VRCOMMAND.CHANNELS.CHAN.CHANINPORT);
  check(inPort >= 48100 && inPort <= 48140, 'the router chose the logger at its own site', String(inPort));
  check(b.stations.size === 0 && a.stations.size === 1, 'the other site was left for its own router');
  check(a.stations.get('D-via').controlVia === '127.0.0.1:5070', 'the recording will name this router', a.stations.get('D-via').controlVia);
  check(a.stations.get('D-via').ip === '127.0.0.1', 'the logger records the turret, not the router');

  const closed = new Promise((resolve) => turret.once('close', () => resolve(true)));
  a.moveCalls = true;
  a.mode = 'draining';
  check(await closed, 'draining the logger closes the turret session');
  await new Promise((r) => setTimeout(r, 50));
  check(proxy.sessions.size === 0, 'the router drops the forwarded session');

  await proxy.setView(view(aPort, bPort, acceptPort, 'draining'));
  const refused = await new Promise((resolve) => {
    const s = net.connect(acceptPort, '127.0.0.1');
    s.on('error', () => {});
    s.on('close', () => resolve(true));
    setTimeout(() => resolve(false), 800);
  });
  check(refused && b.stations.size === 0, 'a router whose own loggers are drained does not borrow the other site');

  proxy.mode = 'active';
  await proxy.setView({
    orgUnitId: null,
    groups: [{ vrcLoggers: [{ id: 12, name: 'dc2', address: `127.0.0.1:${bPort}`, acceptPort, orgUnitId: 2, activeCalls: 0, maxSessions: 10, online: true, mode: 'active' }] }],
  });
  const again = await connect(acceptPort);
  again.write(protocol.frame(hello('D-router')));
  const againDoc = await xml2js.parseStringPromise((await readFrame(again)).toString('utf8'), { explicitArray: false });
  check(Number(againDoc.VRCOMMAND.CHANNELS.CHAN.CHANINPORT) >= 48200, 'with no logger at this site the router uses a logger that is up');
  const gone = new Promise((resolve) => again.once('close', () => resolve(true)));
  proxy.mode = 'draining';
  check(await gone, 'draining the router closes the turret session');

  proxy.stop();
  await a.stop();
  await b.stop();
  fs.rmSync(TMP, { recursive: true, force: true });
  if (fails) process.exit(1);
  console.log('all passed');
}

main().catch((err) => { console.error(err); process.exit(1); });
