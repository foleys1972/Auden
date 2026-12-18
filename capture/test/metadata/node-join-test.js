#!/usr/bin/env node
'use strict';
/**
 * Joining a new server (in process, against the console database; test rows are removed afterwards):
 *   - the SIPRec Node app asks to join (public API): it gets a secret and a code, and waits
 *   - the request is listed for admins with its code; polling with a wrong secret finds nothing
 *   - an admin approves it (site, and for a router its integrations): the node is registered
 *   - the app collects its token once; the token works for the node API; a second collection gets nothing
 *   - a rejected request tells the app why; a cancelled one is gone from the list of waiting requests
 *
 *   node test/metadata/node-join-test.js
 */
process.chdir(require('path').join(__dirname, '..', '..'));
const express = require('express');
const dbm = require('../../server/db');
const access = require('../../server/services/access');
const { errorHandler } = require('../../server/http');

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
let fails = 0;
const check = (ok, label, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra !== '' ? ` — ${extra}` : ''}`); if (!ok) fails++; };

(async () => {
  await dbm.open(quiet);
  const db = dbm.db();
  const { rows: [user] } = await db.query("SELECT * FROM users WHERE username = 'smoketest'");
  const { rows: [root] } = await db.query('SELECT id FROM org_units WHERE parent_id IS NULL ORDER BY id LIMIT 1');
  const { rows: [src] } = await db.query("SELECT id, name FROM integrations WHERE type IN ('sip', 'bt_siprec', 'cisco_cucm') AND retired_at IS NULL ORDER BY id LIMIT 1");
  const app = express();
  app.use(express.json());
  app.use('/api/ingest', require('../../server/routes/ingest')(quiet));
  app.use('/api/join', require('../../server/routes/join')());
  app.use(async (req, res, next) => { req.user = user; req.access = await access.load(user.id); next(); });
  app.use('/api/recorders', require('../../server/routes/recorders')());
  app.use(errorHandler(quiet));
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const call = async (method, url, body, headers = {}) => {
    const res = await fetch(`${base}${url}`, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  const n = Date.now().toString(36);
  const made = { joins: [], recorders: [] };
  try {
    let r = await call('GET', '/join/hello');
    check(r.status === 200 && r.body.siprecConsole === true, 'the console answers the app’s hello');

    // 1. ask to join
    r = await call('POST', '/join', { role: 'router', name: `join-rt-${n}`, hostname: 'NEW-ROUTER-01', advertiseIp: '192.0.2.50', localIps: ['192.0.2.50'], version: '9.9.9' });
    check(r.status === 201 && r.body.secret && /^[A-Z2-9]{3}-[A-Z2-9]{3}$/.test(r.body.code), 'join request accepted, with a secret and a code', `${r.status} ${r.body.code}`);
    const J = r.body; made.joins.push(J.id);
    r = await call('GET', `/join/${J.id}`, null, { 'X-Join-Secret': J.secret });
    check(r.status === 200 && r.body.status === 'pending' && r.body.code === J.code, 'the app sees it waiting');
    r = await call('GET', `/join/${J.id}`, null, { 'X-Join-Secret': 'x'.repeat(40) });
    check(r.status === 404, 'a wrong secret finds nothing', r.status);

    // 2. listed for admins
    r = await call('GET', '/recorders/join-requests');
    const listed = (r.body.requests || []).find((x) => x.id === J.id);
    check(listed && listed.status === 'pending' && listed.code === J.code && listed.hostname === 'NEW-ROUTER-01' && !('secret_hash' in listed) && !('sealed_token' in listed),
      'admins see it with its code and host (not its secret)');

    // 3. approve as a router of an integration
    r = await call('POST', `/recorders/join-requests/${J.id}/approve`, { orgUnitId: root.id, integrationIds: src ? [src.id] : [] });
    check(r.status === 200 && r.body.recorderId && !r.body.token, 'approved: the node is registered, and the token is not shown to the admin', r.status);
    made.recorders.push(r.body.recorderId);
    const { rows: [ri] } = await db.query('SELECT integration_id FROM router_integrations WHERE router_id = $1', [r.body.recorderId]);
    check(!src || (ri && Number(ri.integration_id) === Number(src.id)), 'the router serves the integration chosen on approval', src ? src.name : 'no source integration in this database');
    r = await call('POST', `/recorders/join-requests/${J.id}/approve`, { orgUnitId: root.id });
    check(r.status === 409, 'it cannot be approved twice', r.status);

    // 4. the app collects the token, once
    r = await call('GET', `/join/${J.id}`, null, { 'X-Join-Secret': J.secret });
    const token = r.body.token;
    check(r.body.status === 'collected' && /^rec_\d+_/.test(token || '') && r.body.recorder && r.body.recorder.role === 'router', 'the app collects its token', r.body.status);
    const cfg = await fetch(`${base}/ingest/config`, { headers: { Authorization: `Bearer ${token}` } });
    check(cfg.status === 200, 'the collected token works on the node API', cfg.status);
    r = await call('GET', `/join/${J.id}`, null, { 'X-Join-Secret': J.secret });
    check(r.body.status === 'collected' && !r.body.token, 'a second poll does not hand the token out again');
    const { rows: [left] } = await db.query('SELECT sealed_token FROM node_join_requests WHERE id = $1', [J.id]);
    check(left.sealed_token === null, 'the console keeps no copy of the token once collected');

    // 5. reject and cancel
    r = await call('POST', '/join', { role: 'logger', name: `join-lg-${n}` });
    const K = r.body; made.joins.push(K.id);
    r = await call('POST', `/recorders/join-requests/${K.id}/reject`, { reason: 'not one of ours' });
    r = await call('GET', `/join/${K.id}`, null, { 'X-Join-Secret': K.secret });
    check(r.body.status === 'rejected' && r.body.reason === 'not one of ours', 'a rejected request tells the app why', JSON.stringify(r.body));
    r = await call('POST', '/join', { role: 'importer', name: `join-im-${n}` });
    const L = r.body; made.joins.push(L.id);
    r = await call('DELETE', `/join/${L.id}`, null, { 'X-Join-Secret': L.secret });
    r = await call('GET', '/recorders/join-requests');
    check(!(r.body.requests || []).some((x) => x.id === L.id && x.status === 'pending'), 'a cancelled request no longer waits');

    // 6. bad requests
    r = await call('POST', '/join', { role: 'admin', name: 'x' });
    check(r.status === 400, 'an unknown role is refused', r.status);
  } catch (err) {
    check(false, 'test ran', err.stack);
  } finally {
    await db.query('DELETE FROM node_join_requests WHERE id = ANY($1::bigint[])', [made.joins]);
    await db.query('DELETE FROM recorders WHERE id = ANY($1::bigint[])', [made.recorders]);
    server.close();
    console.log(fails ? `\n${fails} FAILED` : '\nall passed');
    process.exit(fails ? 1 : 0);
  }
})();
