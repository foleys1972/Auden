#!/usr/bin/env node
'use strict';
/**
 * IPTrade recorder API (FID-REC-GEN-01), no console needed:
 *   a turret frames VRCOMMAND the way the specification describes, the logger answers,
 *   RTP copied to the returned ports is archived, and direction 2 is an internal call.
 *
 *   node test/metadata/vrcommand-test.js
 */
const dgram = require('dgram');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const xml2js = require('xml2js');
const protocol = require('../../vrc/lib/protocol');
const { Engine } = require('../../vrc/lib/engine');
const callMeta = require('../../server/services/call-meta');
const quality = require('../../server/services/quality');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'siprec-vrc-'));
const quiet = { info() {}, warn() {}, error() {}, debug() {} };
let fails = 0;
const check = (ok, label, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra !== '' ? ` — ${extra}` : ''}`); if (!ok) fails++; };

function rtp(seq, ts) {
  const b = Buffer.alloc(12 + 160);
  b[0] = 0x80;
  b[1] = 0;
  b.writeUInt16BE(seq, 2);
  b.writeUInt32BE(ts, 4);
  b.writeUInt32BE(0x11111111, 8);
  b.fill(0xff, 12);
  return b;
}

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

async function exchange(socket, xml) {
  socket.write(protocol.frame(xml));
  const body = await readFrame(socket);
  return protocol.parse(body);
}

const hello = (stid) => `<?xml version="1.0" encoding="utf-8"?>
<VRCOMMAND ID="hello" TRANSID="1">
 <SRC><STID>${stid}</STID><SUID>jsmith</SUID></SRC>
 <CLIENTTYPE>Turret</CLIENTTYPE>
 <CHANNELS><CHAN><CHANID>0</CHANID><DEVICES>HS1</DEVICES></CHAN><CHAN><CHANID>1</CHANID><DEVICES>HS2</DEVICES></CHAN></CHANNELS>
 <MODE>SEPARATED</MODE>
</VRCOMMAND>`;

const startXml = (stid, recid, extra = '', chan = 0) => `<?xml version="1.0" encoding="utf-8"?>
<VRCOMMAND ID="startrecording" TRANSID="2"${extra}>
 <SRC><STID>${stid}</STID><SUID>jsmith</SUID><RECID>${recid}</RECID><CHANID>${chan}</CHANID></SRC>
 <CDR>
  <CALL>
   <SIPCALLID>call-1</SIPCALLID>
   <SRCURI DISPLAYNAME="Jane">sip:jane@turret</SRCURI>
   <DSTURI DISPLAYNAME="Desk">sip:9000@tpo</DSTURI>
   <SIPCALLDIRECTION>2</SIPCALLDIRECTION>
   <TYPE>2</TYPE>
   <DEVICEID>0</DEVICEID>
   <TURRETID>T-9</TURRETID>
  </CALL>
  <CODEC>G711u</CODEC>
  <MODE>SEPARATED</MODE>
 </CDR>
</VRCOMMAND>`;

const stopXml = (stid, recid, transid) => `<?xml version="1.0" encoding="utf-8"?>
<VRCOMMAND ID="stoprecording" TRANSID="${transid}">
 <SRC><STID>${stid}</STID><SUID>jsmith</SUID><RECID>${recid}</RECID></SRC>
 <CDR><CALL><SIPCALLID>call-1</SIPCALLID></CALL></CDR>
</VRCOMMAND>`;

function engine(portRange, opts = {}) {
  return new Engine({
    bindings: [{ port: 0, integrationId: 7, allowed: opts.allowed || [], keepAliveMs: 0, maxStations: 4, maxCalls: 4 }],
    advertiseIp: '127.0.0.1', listenIp: '127.0.0.1', rtpIp: '127.0.0.1',
    rtpPortMin: portRange[0], rtpPortMax: portRange[1], spoolDir: TMP, allowAny: opts.allowAny !== false, log: quiet,
  });
}

async function main() {
  const one = engine([47100, 47140]);
  await one.start();
  const sock = await connect(one.servers[0].address().port);
  const broken = await exchange(sock, '<?xml version="1.0"?><not-xml');
  check(broken.code === 'VRC!E0001', 'a document that is not XML is refused', broken.code);
  const early = await exchange(sock, startXml('D1', 'R-early'));
  check(early.code === 'VRC!E1001', 'StartRecording before Hello is refused', early.code);
  const hi = await exchange(sock, hello('D1'));
  check(hi.code === '0', 'Hello succeeds', hi.code);
  const again = await exchange(sock, hello('D1'));
  check(again.code === 'VRC!E1002', 'a second Hello for the same station is refused', again.code);
  sock.destroy();
  await one.stop();

  const two = engine([47200, 47240]);
  await two.start();
  const s2 = await connect(two.servers[0].address().port);
  const ka = await exchange(s2, '<?xml version="1.0" encoding="utf-8"?><VRCOMMAND ID="keepalive" TRANSID="9"></VRCOMMAND>');
  check(ka.id === 'keepalivereply', 'KeepAlive is answered', ka.id);

  s2.write(protocol.frame(hello('D2')));
  const helloDoc = await xml2js.parseStringPromise((await readFrame(s2)).toString('utf8'), { explicitArray: false });
  const chan = [].concat(helloDoc.VRCOMMAND.CHANNELS.CHAN)[0];
  const inPort = Number(chan.CHANINPORT);
  const outPort = Number(chan.CHANOUTPORT);
  check(chan.CHANINIP === '127.0.0.1' && inPort >= 47200 && outPort !== inPort, 'Hello returns a port pair', `${chan.CHANINIP}:${inPort}/${outPort}`);

  s2.write(protocol.frame(startXml('D2', 'REC-1')));
  const startDoc = await xml2js.parseStringPromise((await readFrame(s2)).toString('utf8'), { explicitArray: false });
  check(startDoc.VRCOMMAND.OUT.CODE === '0', 'StartRecording succeeds', startDoc.VRCOMMAND.OUT.CODE);
  check(Number(startDoc.VRCOMMAND.RTP.INPORT) === inPort && Number(startDoc.VRCOMMAND.RTP.OUTPORT) === outPort, 'StartRecording returns the channel ports');
  const dup = await exchange(s2, startXml('D2', 'REC-1'));
  check(dup.code === 'VRC!E2001', 'the same record context is not opened twice', dup.code);

  const udp = dgram.createSocket('udp4');
  for (let i = 0; i < 5; i++) {
    udp.send(rtp(i, i * 160), inPort, '127.0.0.1');
    udp.send(rtp(i, i * 160), outPort, '127.0.0.1');
  }
  await new Promise((r) => setTimeout(r, 300));
  const archived = new Promise((resolve) => two.once('archived', resolve));
  const stopped = exchange(s2, stopXml('D2', 'REC-1', '3'));
  const session = await archived;
  const stopReply = await stopped;
  check(stopReply.id === 'stoprecordingreply' && stopReply.code === '0', 'StopRecording is answered', stopReply.code);
  check(session.direction === 'internal', 'direction 2 is internal', session.direction);
  check(session.siprec.protocol === 'vrcommand' && session.siprec.mode === 'separated', 'the archive says how it was recorded');
  check(session.identities.some((i) => i.kind === 'login' && i.value === 'jsmith'), 'the logged-in user is an identity');
  check(session.streams.length === 2 && session.streams.every((st) => st.stats && st.stats.received >= 5), 'both audio directions were kept', session.streams.map((st) => st.stats && st.stats.received).join(','));
  const built = callMeta.build({
    r: { ...session, channel: 'bt_vrcommand' },
    uuid: 'u', start: new Date(session.startTime), end: new Date(session.endTime),
    pl: { orgUnitId: 1, traderId: null }, trader: null, farPerson: null, recorder: null, q: null,
  });
  check(String(built.signaling_id).startsWith('VRCOMMAND'), 'call metadata names the recorder API', built.signaling_id);
  check(built.direction_id === 'internal', 'call metadata direction is internal', built.direction_id);
  check(String(built.bt_directions).includes('Internal'), 'direction 2 is labelled internal', built.bt_directions);
  check(built.bt_user_id === 'jsmith' && built.bt_call_types === 'Intercom', 'user and call type are kept', `${built.bt_user_id} ${built.bt_call_types}`);

  const passive = await exchange(s2, startXml('D2', 'REC-2', ' MODE="passive"'));
  check(passive.code === '0', 'a passive StartRecording is accepted', passive.code);
  let passiveArchived = false;
  two.once('archived', () => { passiveArchived = true; });
  const passiveStop = await exchange(s2, stopXml('D2', 'REC-2', '4'));
  await new Promise((r) => setTimeout(r, 100));
  check(passiveStop.code === '0' && !passiveArchived, 'a passive recording that never took audio is not archived');

  udp.close();
  s2.destroy();
  await two.stop();

  const locked = engine([47300, 47310], { allowed: ['10.9.9.9'], allowAny: false });
  await locked.start();
  const denied = await new Promise((resolve) => {
    const s = net.connect(locked.servers[0].address().port, '127.0.0.1');
    s.on('data', () => resolve(false));
    s.on('close', () => resolve(true));
    setTimeout(() => resolve(false), 500);
  });
  check(denied, 'a turret that is not on the integration is disconnected');
  await locked.stop();

  check(String(quality.ended('logger drained')).includes('drained'), 'a drained logger explains why the recording closed');

  // A reserve session is closed as soon as the logger drains, so the turret fails over elsewhere.
  const reserve = engine([47400, 47440]);
  await reserve.start();
  const reservePort = reserve.servers[0].address().port;
  const rs = await connect(reservePort);
  await exchange(rs, hello('D-reserve'));
  const passiveOpen = await exchange(rs, startXml('D-reserve', 'REC-P', ' MODE="passive"'));
  check(passiveOpen.code === '0', 'reserve logger accepts a passive recording', passiveOpen.code);
  let reserveArchived = false;
  reserve.once('archived', () => { reserveArchived = true; });
  const reserveClosed = new Promise((resolve) => rs.once('close', () => resolve(true)));
  reserve.mode = 'draining';
  check(await reserveClosed, 'draining closes a reserve control session');
  await new Promise((r) => setTimeout(r, 50));
  check(!reserveArchived && reserve.stations.size === 0, 'a reserve session is not archived');
  const refused = await new Promise((resolve) => {
    const s = net.connect(reservePort, '127.0.0.1');
    let data = false;
    s.on('data', () => { data = true; });
    s.on('error', () => {});
    s.on('close', () => resolve(!data));
    setTimeout(() => resolve(false), 500);
  });
  check(refused, 'a drained logger accepts no new control session');
  await reserve.stop();

  // Calls already recording stay until "move calls", which closes the session and keeps the audio.
  const held = engine([47500, 47540]);
  await held.start();
  const hs = await connect(held.servers[0].address().port);
  await exchange(hs, hello('D-held'));
  hs.write(protocol.frame(startXml('D-held', 'REC-LIVE')));
  const liveDoc = await xml2js.parseStringPromise((await readFrame(hs)).toString('utf8'), { explicitArray: false });
  const livePort = Number(liveDoc.VRCOMMAND.RTP.INPORT);
  const holdUdp = dgram.createSocket('udp4');
  for (let i = 0; i < 4; i++) holdUdp.send(rtp(i, i * 160), livePort, '127.0.0.1');
  await new Promise((r) => setTimeout(r, 200));
  const passiveHeld = await exchange(hs, startXml('D-held', 'REC-WAIT', ' MODE="passive"', 1));
  check(passiveHeld.code === '0', 'a second channel can wait as a reserve', passiveHeld.code);
  held.mode = 'draining';
  await new Promise((r) => setTimeout(r, 100));
  check(held.activeCalls() === 1 && held.stations.size === 1, 'a call in progress stays until move calls is chosen');
  const backup = await exchange(hs, `<?xml version="1.0" encoding="utf-8"?>
<VRCOMMAND ID="startbackuprecording" TRANSID="8">
 <SRC><STID>D-held</STID><SUID>jsmith</SUID><RECID>REC-WAIT</RECID></SRC>
</VRCOMMAND>`);
  check(backup.code === 'VRC!E2001' && held.activeCalls() === 1, 'a drained logger does not take over a reserve call', backup.code);
  const moved = new Promise((resolve) => held.once('archived', resolve));
  const movedClosed = new Promise((resolve) => hs.once('close', () => resolve(true)));
  held.moveCalls = true;
  const movedSession = await moved;
  check(movedSession.endReason === 'logger drained', 'move calls closes the recording because the logger was drained', movedSession.endReason);
  check(movedSession.streams.some((st) => st.stats && st.stats.received >= 4), 'audio up to the drain is kept');
  check(await movedClosed && held.stations.size === 0, 'move calls closes the control session');
  holdUdp.close();
  await held.stop();

  fs.rmSync(TMP, { recursive: true, force: true });
  if (fails) process.exit(1);
  console.log('all passed');
}

main().catch((err) => { console.error(err); process.exit(1); });
