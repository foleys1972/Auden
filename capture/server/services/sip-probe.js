'use strict';
/**
 * The console's own check that routers and loggers answer SIP.
 *
 * A heartbeat only says a node's program is running and can reach the console. It does not say the node answers
 * calls, and a node cut off from the console can still be taking them. So every 10 seconds the console sends each
 * enabled router and logger the same SIP OPTIONS keepalive an SBC or CUCM sends, to the address the node reports,
 * and notes whether any SIP answer comes back (200, or 503 from a node that is draining or has nowhere to place calls).
 *
 * Each node is then in one of four states:
 *   answering      it answered the last check
 *   not_answering  it answered before and has now failed three checks running: a fault
 *   unreachable    it has never answered since the console started: most likely the console's address is not
 *                  allowed through to the node's SIP port (node firewalls admit only SBCs and CUCM). No alert is
 *                  raised for this: allow the console's address on the nodes to have them checked.
 *   unknown        not checked yet, or the node reports no TCP or UDP SIP address (TLS-only nodes are not checked)
 * Results are kept in memory: after a console restart every node is checked again within seconds.
 */
const net = require('net');
const dgram = require('dgram');
const crypto = require('crypto');
const { db } = require('../db');

const EVERY_MS = 10000;
const TIMEOUT_MS = 3000;
const FAILS = 3; // checks failed in a row before a node that used to answer counts as not answering

const state = new Map(); // recorder id -> { ok, code, at, lastOkAt, fails, everOk, error, address, transport, rttMs }

/** Where and how to reach a node's SIP port, from what it reports in its heartbeats. */
function targetOf(n) {
  const st = n.status || {};
  const m = /^\[?([^\]]+?)\]?:(\d+)$/.exec(String(st.sipAddress || ''));
  if (!m) return null;
  const listening = String(st.sipListening || '');
  const transport = /tcp/i.test(listening) ? 'tcp' : /udp/i.test(listening) ? 'udp' : null;
  return transport ? { ip: m[1], port: Number(m[2]), transport } : null;
}

function optionsRequest(ip, port, transport, from) {
  const id = crypto.randomBytes(8).toString('hex');
  return [
    `OPTIONS sip:${ip}:${port} SIP/2.0`,
    `Via: SIP/2.0/${transport.toUpperCase()} ${from};branch=z9hG4bK${id};rport`,
    'Max-Forwards: 70',
    `From: <sip:console-check@${from.split(':')[0]}>;tag=${id.slice(0, 10)}`,
    `To: <sip:${ip}:${port}>`,
    `Call-ID: ${id}@console-check`,
    'CSeq: 1 OPTIONS',
    'User-Agent: recorder-console-check',
    'Content-Length: 0',
    '', '',
  ].join('\r\n');
}

const statusOf = (text) => { const m = /^SIP\/2\.0 (\d{3})/.exec(text); return m ? Number(m[1]) : null; };

/**
 * One OPTIONS to one address. @returns {Promise<{ok:boolean, code?:number, rttMs?:number, error?:string}>}
 * ok: a SIP response came back, whatever its status.
 */
function probeAddress(ip, port, transport, timeoutMs = TIMEOUT_MS) {
  const t0 = Date.now();
  return new Promise((resolve) => {
    let done = false;
    let sock;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { if (transport === 'tcp') sock.destroy(); else sock.close(); } catch { /* closed */ }
      resolve(r);
    };
    const timer = setTimeout(() => finish({ ok: false, error: `no answer in ${timeoutMs / 1000} s` }), timeoutMs);
    const answered = (text) => {
      const code = statusOf(text);
      if (code) finish({ ok: true, code, rttMs: Date.now() - t0 });
    };
    if (transport === 'tcp') {
      let buf = '';
      sock = net.connect({ host: ip, port });
      sock.once('connect', () => sock.write(optionsRequest(ip, port, 'tcp', `${sock.localAddress}:${sock.localPort}`)));
      sock.on('data', (d) => { buf += d.toString('latin1'); if (buf.includes('\r\n\r\n')) answered(buf); });
      sock.once('error', (err) => finish({ ok: false, error: err.code === 'ECONNREFUSED' ? 'connection refused (nothing is listening)' : err.message }));
      sock.once('close', () => finish({ ok: false, error: 'connection closed without an answer' }));
    } else {
      sock = dgram.createSocket('udp4');
      sock.once('error', (err) => finish({ ok: false, error: err.message }));
      sock.on('message', (d) => answered(d.toString('latin1')));
      sock.bind(0, () => {
        const a = sock.address();
        sock.send(Buffer.from(optionsRequest(ip, port, 'udp', `${a.address === '0.0.0.0' ? '127.0.0.1' : a.address}:${a.port}`)), port, ip, (err) => { if (err) finish({ ok: false, error: err.message }); });
      });
    }
  });
}

/** Notes one check's result for a node. */
function record(id, target, r, now = Date.now()) {
  const prev = state.get(id) || { fails: 0, everOk: false, lastOkAt: null };
  state.set(id, {
    ok: r.ok, code: r.code || null, at: now, rttMs: r.rttMs || null, error: r.ok ? null : r.error || 'no answer',
    lastOkAt: r.ok ? now : prev.lastOkAt, fails: r.ok ? 0 : prev.fails + 1, everOk: prev.everOk || r.ok,
    address: `${target.ip}:${target.port}`, transport: target.transport,
  });
}

/** Checks every enabled router and logger once. */
async function runOnce() {
  const { rows } = await db().query("SELECT id, status FROM recorders WHERE enabled AND role IN ('router', 'logger')");
  const seen = new Set();
  await Promise.all(rows.map(async (n) => {
    const t = targetOf(n);
    if (!t) return;
    seen.add(Number(n.id));
    record(Number(n.id), t, await probeAddress(t.ip, t.port, t.transport));
  }));
  for (const id of state.keys()) if (!seen.has(id)) state.delete(id); // disabled, removed, or no longer reporting an address
  return rows.length;
}

const fresh = (s) => !!s && Date.now() - s.at < EVERY_MS * 3;
/** The node answered the last check. */
const answering = (id) => { const s = state.get(Number(id)); return fresh(s) && s.ok; };
/** The node used to answer and has failed FAILS checks running. */
const failing = (id) => { const s = state.get(Number(id)); return fresh(s) && s.everOk && s.fails >= FAILS; };

/** For the health pages: { state, code, lastOkAt, error, address, transport, rttMs } */
function view(id) {
  const s = state.get(Number(id));
  if (!fresh(s)) return { state: 'unknown' };
  const st = s.ok ? 'answering' : s.everOk ? (s.fails >= FAILS ? 'not_answering' : 'answering') : (s.fails >= FAILS ? 'unreachable' : 'unknown');
  return { state: st, code: s.code, lastOkAt: s.lastOkAt ? new Date(s.lastOkAt).toISOString() : null, error: s.error, address: s.address, transport: s.transport, rttMs: s.rttMs, fails: s.fails };
}

let running = false;
function start(log) {
  const pass = async () => {
    if (running) return;
    running = true;
    try { await runOnce(); } catch (err) { log.warn({ err: err.message }, 'SIP check of the nodes failed'); } finally { running = false; }
  };
  setTimeout(pass, 2000).unref();
  setInterval(pass, EVERY_MS).unref();
}

module.exports = { start, runOnce, probeAddress, targetOf, record, answering, failing, view, state, EVERY_MS, FAILS };
