#!/usr/bin/env node
'use strict';
/**
 * Logger restart requests require an Administrator, drain before delivery, wait for an empty spool,
 * and complete only after the logger reports a new process instance.
 *
 *   node test/metadata/logger-restart-test.js
 */
process.chdir(require('path').join(__dirname, '..', '..'));
const express = require('express');
const dbm = require('../../server/db');
const access = require('../../server/services/access');
const { errorHandler } = require('../../server/http');

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
let fails = 0;
const check = (ok, label, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra !== '' ? ` — ${extra}` : ''}`);
  if (!ok) fails++;
};

(async () => {
  await dbm.open(quiet);
  const db = dbm.db();
  const { rows: [admin] } = await db.query(
    `SELECT u.* FROM users u JOIN user_grants g ON g.user_id = u.id
     JOIN roles r ON r.id = g.role_id WHERE r.name = 'Administrator' AND u.active ORDER BY u.id LIMIT 1`,
  );
  if (!admin) throw new Error('needs an active Administrator in the console database');
  const acc = await access.load(admin.id);
  const orgUnitId = acc.units('integrations.manage')[0];
  if (!orgUnitId) throw new Error('Administrator needs integrations.manage');

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.user = admin;
    req.access = req.headers['x-test-nonadmin'] ? { has: () => true, grants: [] } : acc;
    next();
  });
  app.use('/api/recorders', require('../../server/routes/recorders')());
  app.use('/api/ingest', require('../../server/routes/ingest')(quiet));
  app.use(errorHandler(quiet));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const call = async (method, url, body, token, extraHeaders = {}) => {
    const res = await fetch(`${base}${url}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...extraHeaders, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  let recorderId;
  try {
    const name = `logger-restart-test-${Date.now().toString(36)}`;
    const created = await call('POST', '/recorders', { role: 'logger', name, orgUnitId });
    if (created.status !== 201) throw new Error(`register logger: ${created.status} ${JSON.stringify(created.body)}`);
    recorderId = created.body.id;
    const instance = new Date(Date.now() - 60000).toISOString();
    await db.query(
      `UPDATE recorders SET enabled = true, mode = 'active', last_seen_at = now(),
         status = $2::jsonb WHERE id = $1`,
      [recorderId, JSON.stringify({ startedAt: instance, activeCalls: 0, spoolSessions: 0 })],
    );

    let response = await call('POST', `/recorders/${recorderId}/restart`, {
      reason: 'integration test', confirm: true,
    }, null, { 'X-Test-NonAdmin': 'true' });
    check(response.status === 403, 'non-Administrators cannot request a logger restart');
    let { rows: [pending] } = await db.query(
      "SELECT id FROM recorder_restart_requests WHERE recorder_id = $1 AND status IN ('pending', 'delivered')", [recorderId],
    );
    check(!pending, 'rejected restart request does not change the logger');

    response = await call('POST', `/recorders/${recorderId}/restart`, {
      reason: 'integration test', confirm: true,
    });
    check(response.status === 202, 'Administrator can request a logger restart', JSON.stringify(response.body));
    let { rows: [request] } = await db.query(
      'SELECT id, status FROM recorder_restart_requests WHERE recorder_id = $1 ORDER BY id DESC LIMIT 1', [recorderId],
    );
    let { rows: [state] } = await db.query('SELECT mode, drain_move FROM recorders WHERE id = $1', [recorderId]);
    check(request && request.status === 'pending' && state.mode === 'draining' && state.drain_move,
      'request drains the logger and schedules call movement');

    response = await call('POST', `/recorders/${recorderId}/mode`, { mode: 'active' });
    ({ rows: [request] } = await db.query(
      'SELECT status FROM recorder_restart_requests WHERE id = $1', [request.id],
    ));
    check(response.status === 200 && request.status === 'cancelled', 'returning the logger to service cancels a queued restart');

    response = await call('POST', `/recorders/${recorderId}/restart`, { reason: 'integration test', confirm: true });
    check(response.status === 202, 'a new restart request can be queued after cancellation');
    const heartbeat = (body) => call('POST', '/ingest/heartbeat', body, created.body.token);
    response = await heartbeat({ startedAt: instance, activeCalls: 1, spoolSessions: 0 });
    check(response.status === 200 && !response.body.restart, 'restart is withheld while a call is active');
    response = await heartbeat({ startedAt: instance, activeCalls: 0, spoolSessions: 1 });
    check(response.status === 200 && !response.body.restart, 'restart is withheld while spool uploads remain');
    response = await heartbeat({ startedAt: instance, activeCalls: 0, spoolSessions: 0 });
    const restartId = response.body.restart && response.body.restart.id;
    check(response.status === 200 && response.body.mode === 'maintenance' && restartId, 'restart is delivered after calls and uploads are clear');

    response = await heartbeat({ startedAt: new Date().toISOString(), activeCalls: 0, spoolSessions: 0 });
    ({ rows: [request] } = await db.query('SELECT status FROM recorder_restart_requests WHERE id = $1', [restartId]));
    check(response.status === 200 && !response.body.restart && request.status === 'completed', 'new process heartbeat completes the restart request');
  } finally {
    if (recorderId) await db.query('DELETE FROM recorders WHERE id = $1', [recorderId]);
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    await dbm.close();
  }
  process.exitCode = fails ? 1 : 0;
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
