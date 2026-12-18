#!/usr/bin/env node
'use strict';
/**
 * The console's own SIP check of routers and loggers (server/services/sip-probe.js) and the alerts built on it.
 *
 *   node test/monitoring/sip-probe-test.js          the check itself, against small SIP servers started here: no database
 *   node test/monitoring/sip-probe-test.js --db     also the alert rules, with the console database's real nodes and
 *                                                   their state changed in this process only (nothing is written)
 */
process.chdir(require('path').join(__dirname, '..', '..'));
const net = require('net');
const dgram = require('dgram');
const probe = require('../../server/services/sip-probe');

let fails = 0;
const check = (ok, label, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra !== '' ? ` — ${extra}` : ''}`); if (!ok) fails++; };

/** A SIP endpoint that answers every request with `status`, echoing the headers a response must carry. */
const answer = (req, status) => {
  const h = (n) => (new RegExp(`^${n}:.*$`, 'mi').exec(req) || [''])[0];
  return [`SIP/2.0 ${status} ${status === 200 ? 'OK' : 'Service Unavailable'}`, h('Via'), h('From'), `${h('To')};tag=t1`, h('Call-ID'), h('CSeq'), 'Content-Length: 0', '', ''].join('\r\n');
};
const tcpServer = (status) => new Promise((resolve) => {
  const s = net.createServer((sock) => { sock.on('data', (d) => { if (status) sock.write(answer(d.toString(), status)); }); sock.on('error', () => {}); });
  s.listen(0, '127.0.0.1', () => resolve(s));
});
const udpServer = (status) => new Promise((resolve) => {
  const s = dgram.createSocket('udp4');
  s.on('message', (d, r) => s.send(Buffer.from(answer(d.toString(), status)), r.port, r.address));
  s.bind(0, '127.0.0.1', () => resolve(s));
});

async function checks() {
  const ok = await tcpServer(200);
  const busy = await tcpServer(503);
  const mute = await tcpServer(0); // accepts the connection, never answers: a hung node
  const udp = await udpServer(200);
  let r = await probe.probeAddress('127.0.0.1', ok.address().port, 'tcp', 1000);
  check(r.ok && r.code === 200 && r.rttMs < 500, 'check: a node that answers 200 over TCP is answering', JSON.stringify(r));
  r = await probe.probeAddress('127.0.0.1', busy.address().port, 'tcp', 1000);
  check(r.ok && r.code === 503, 'check: 503 (draining, or nowhere to place calls) is still an answer, and its code is kept');
  r = await probe.probeAddress('127.0.0.1', udp.address().port, 'udp', 1000);
  check(r.ok && r.code === 200, 'check: the same over UDP');
  r = await probe.probeAddress('127.0.0.1', mute.address().port, 'tcp', 400);
  check(!r.ok && /no answer/.test(r.error), 'check: a node that accepts the connection but says nothing is not answering', r.error);
  const port = ok.address().port;
  await new Promise((res) => ok.close(res));
  r = await probe.probeAddress('127.0.0.1', port, 'tcp', 1000);
  check(!r.ok && /refused/.test(r.error), 'check: a closed port is not answering', r.error);
  r = await probe.probeAddress('127.0.0.1', port, 'udp', 400);
  check(!r.ok, 'check: nor is it over UDP (no answer)');
  busy.close(); mute.close(); udp.close();

  check(JSON.stringify(probe.targetOf({ status: { sipAddress: '10.1.2.3:5060', sipListening: 'udp+tcp:0.0.0.0:5060' } })) === '{"ip":"10.1.2.3","port":5060,"transport":"tcp"}'
    && probe.targetOf({ status: { sipAddress: '10.1.2.3:5060', sipListening: 'udp:0.0.0.0:5060' } }).transport === 'udp'
    && probe.targetOf({ status: { sipAddress: '10.1.2.3:5061', sipListening: 'tls:0.0.0.0:5061' } }) === null && probe.targetOf({ status: {} }) === null,
  'target: TCP when the node listens on it, else UDP; a TLS-only node or one with no address is not checked');
}

function states() {
  const t = { ip: '127.0.0.1', port: 1, transport: 'tcp' };
  probe.state.clear();
  check(probe.view(1).state === 'unknown' && !probe.answering(1) && !probe.failing(1), 'state: unknown before the first check');
  probe.record(1, t, { ok: true, code: 200 });
  check(probe.view(1).state === 'answering' && probe.answering(1), 'state: answering after an answer');
  probe.record(1, t, { ok: false, error: 'x' });
  probe.record(1, t, { ok: false, error: 'x' });
  check(probe.view(1).state === 'answering' && !probe.failing(1), 'state: one or two missed checks are not a fault yet');
  probe.record(1, t, { ok: false, error: 'connection refused' });
  check(probe.view(1).state === 'not_answering' && probe.failing(1) && !probe.answering(1) && probe.view(1).error === 'connection refused', 'state: three in a row from a node that used to answer is a fault');
  probe.record(1, t, { ok: true, code: 200 });
  check(probe.view(1).state === 'answering' && !probe.failing(1), 'state: one answer clears it');
  for (let i = 0; i < 5; i++) probe.record(2, t, { ok: false, error: 'no answer in 3 s' });
  check(probe.view(2).state === 'unreachable' && !probe.failing(2), 'state: a node that has never answered is "unreachable", not a fault (the console may not be allowed through to it)');
  probe.record(3, t, { ok: true, code: 200 }, Date.now() - probe.EVERY_MS * 4);
  check(probe.view(3).state === 'unknown' && !probe.answering(3), 'state: an old result is not trusted');
  probe.state.clear();
}

async function rules() {
  const quiet = { info() {}, warn() {}, error() {}, debug() {} };
  const dbm = require('../../server/db');
  await dbm.open(quiet);
  const alerts = require('../../server/services/alerts');
  const topology = require('../../server/services/topology');
  const settings = require('../../server/services/settings');
  const m = await settings.get('monitoring');
  const real = topology.loadAll;
  const all = await real();
  const routers = all.nodes.filter((n) => n.role === 'router' && n.enabled && n.mode === 'active');
  if (routers.length < 2) { check(true, 'rules: skipped (needs two active routers registered)'); await dbm.close(); return; }
  const [a, b] = routers;
  const t = { ip: '127.0.0.1', port: 1, transport: 'tcp' };
  const now = new Date().toISOString();
  const old = new Date(Date.now() - 600000).toISOString();
  /** The estate with these routers' heartbeats fresh or stale, everything else as it is. */
  const estate = (seen) => { topology.loadAll = async () => ({ ...all, nodes: all.nodes.map((n) => (seen[n.id] ? { ...n, last_seen_at: seen[n.id] } : n)) }); };
  const about = async () => (await alerts.rules(m)).filter((x) => [`node.offline:recorder:${a.id}`, `node.offline:recorder:${b.id}`, `node.not_answering:recorder:${a.id}`, 'routers.unavailable:estate'].includes(x.key))
    .map((x) => `${x.rule} ${x.severity}`).sort().join(', ');
  const set = (id, ...results) => { probe.state.delete(Number(id)); for (const ok of results) probe.record(Number(id), t, ok ? { ok: true, code: 200 } : { ok: false, error: 'connection refused' }); };

  estate({ [a.id]: now, [b.id]: now }); set(a.id, true); set(b.id, true);
  check(await about() === '', 'rules: both routers reporting and answering: nothing raised', await about());
  set(a.id, true, false, false, false);
  check(await about() === 'node.not_answering critical, routers.unavailable warning', 'rules: one reports in but stops answering: critical for it, and "only one router in service"', await about());
  set(b.id, true, false, false, false);
  check(await about() === 'node.not_answering critical, routers.unavailable critical', 'rules: both report in but neither answers: "no router in service" although every heartbeat is fresh', await about());
  estate({ [a.id]: old, [b.id]: now }); set(a.id, true); set(b.id, true);
  check(await about() === 'node.offline warning', 'rules: one stops reporting but still answers: a warning, and routers still count as in service', await about());
  set(a.id, true, false, false, false);
  check(await about() === 'node.offline critical, routers.unavailable warning', 'rules: it stops answering too: critical', await about());
  estate({ [a.id]: old, [b.id]: old }); set(a.id, true, false, false, false); set(b.id, true, false, false, false);
  check(await about() === 'node.offline critical, node.offline critical, routers.unavailable critical', 'rules: both silent on both counts: each critical, plus "no router in service"', await about());
  set(a.id, false, false, false); set(b.id, false, false, false); estate({ [a.id]: now, [b.id]: now });
  check(await about() === '', 'rules: nodes the console has never been able to reach raise nothing while they report in', await about());
  topology.loadAll = real;
  probe.state.clear();
  await dbm.close();
}

(async () => {
  await checks();
  states();
  if (process.argv.includes('--db')) await rules();
  console.log(fails ? `\n${fails} FAILED` : '\nall passed');
  process.exit(fails ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(1); });
