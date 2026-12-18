#!/usr/bin/env node
'use strict';
/**
 * wba-sim — stands in for a BT TradeSense WBA server until we have access to a real one.
 * Speaks the protocol assumed in server/connectors/wba.js (WebSocket on /api, JSON messages).
 *
 *   node test/wba-sim/wba-sim.js --port 8765 --token secret [--peer http://127.0.0.1:8766] [--name primary]
 *
 * HTTP control (same port):
 *   POST /inject   {"events":[{call_ref, sip_call_id?, login?, turret?, local_extension?, remote_extension?,
 *                              call_direction?, state, time?}]}   → stored and pushed to subscribers
 *   POST /reauth   → sends "reauth_required" to every connected client (grace-time re-auth test)
 *   POST /drop     → closes every client connection (connection-loss test)
 *   GET  /status   → clients, stored events
 * --peer forwards injected events to another wba-sim, so a pool of two shares the same history,
 * as real WBA servers do.
 */
const http = require('http');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const args = process.argv.slice(2);
const get = (k, d) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : d; };
const PORT = Number(get('port', 8765));
const TOKEN = get('token', 'wba-sim-token');
const PEER = get('peer', null);
const NAME = get('name', `wba-sim:${PORT}`);
const log = (m) => console.log(`${new Date().toISOString().slice(11, 23)} [${NAME}] ${m}`);

const events = []; // stored history
const seen = new Set();
const clients = new Set();

function store(e, fromPeer) {
  const ev = {
    type: 'event', category: 'calls',
    id: e.id || crypto.randomUUID(),
    time: e.time || new Date().toISOString(),
    data: {
      call_ref: e.call_ref, sip_call_id: e.sip_call_id || null, login: e.login || null, turret: e.turret || null,
      local_extension: e.local_extension || null, remote_extension: e.remote_extension || null,
      call_direction: e.call_direction || null, state: e.state || null,
    },
  };
  if (seen.has(ev.id)) return null;
  seen.add(ev.id);
  events.push(ev);
  for (const c of clients) if (c.subscribed) c.send(JSON.stringify(ev));
  if (PEER && !fromPeer) {
    fetch(`${PEER}/inject?peer=1`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ events: [ev] }) })
      .catch(() => {});
  }
  return ev;
}

const server = http.createServer((req, res) => {
  const reply = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  if (req.method === 'GET' && req.url.startsWith('/status')) return reply(200, { name: NAME, clients: clients.size, events: events.length });
  if (req.method !== 'POST') return reply(404, { error: 'not found' });
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    if (req.url.startsWith('/inject')) {
      let list;
      try { list = JSON.parse(body || '{}').events || []; } catch { return reply(400, { error: 'bad json' }); }
      const fromPeer = req.url.includes('peer=1');
      const out = list.map((e) => store(e.data ? { ...e.data, id: e.id, time: e.time } : e, fromPeer)).filter(Boolean);
      if (!fromPeer) log(`injected ${out.length} event(s): ${out.map((e) => `${e.data.call_ref}/${e.data.state}`).join(', ')}`);
      return reply(200, { stored: out.length });
    }
    if (req.url.startsWith('/reauth')) { for (const c of clients) c.send(JSON.stringify({ type: 'reauth_required' })); log('re-auth requested'); return reply(200, { clients: clients.size }); }
    if (req.url.startsWith('/drop')) { for (const c of clients) c.terminate(); log('dropped all connections'); return reply(200, { ok: true }); }
    return reply(404, { error: 'not found' });
  });
  return undefined;
});

const wss = new WebSocketServer({ server, path: '/api' });
wss.on('connection', (ws, req) => {
  ws.authed = false;
  ws.subscribed = false;
  const timer = setTimeout(() => { if (!ws.authed) ws.close(4001, 'auth timeout'); }, 10000);
  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw.toString()); } catch { return; }
    if (m.type === 'auth') {
      if (m.token !== TOKEN) { ws.send(JSON.stringify({ type: 'auth_failed', reason: 'invalid token' })); ws.close(4003, 'invalid token'); return; }
      const first = !ws.authed;
      ws.authed = true;
      clearTimeout(timer);
      ws.send(JSON.stringify({ type: 'auth_ok' }));
      if (first) { clients.add(ws); log(`client connected from ${req.socket.remoteAddress}`); } else log('client re-authenticated');
      return;
    }
    if (!ws.authed) { ws.close(4001, 'not authenticated'); return; }
    if (m.type === 'subscribe') ws.subscribed = (m.categories || []).includes('calls');
    else if (m.type === 'get_events') {
      const since = Date.parse(m.start_time || 0) || 0;
      const list = events.filter((e) => Date.parse(e.time) >= since);
      ws.send(JSON.stringify({ type: 'events', events: list }));
      log(`backfill since ${m.start_time}: ${list.length} event(s)`);
    } else if (m.type === 'ping') ws.send(JSON.stringify({ type: 'pong' }));
  });
  ws.on('close', () => { clients.delete(ws); clearTimeout(timer); });
});

server.listen(PORT, '127.0.0.1', () => log(`listening on ws://127.0.0.1:${PORT}/api${PEER ? `, replicating to ${PEER}` : ''}`));
