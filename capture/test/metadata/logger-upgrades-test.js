#!/usr/bin/env node
'use strict';
/**
 * Console upgrade package uploads are Administrator-only, and loggers without the one-time agent bootstrap
 * cannot be drained by a console upgrade request.
 *
 *   node test/metadata/logger-upgrades-test.js
 */
process.chdir(require('path').join(__dirname, '..', '..'));
const fs = require('fs');
const path = require('path');
const express = require('express');
const dbm = require('../../server/db');
const access = require('../../server/services/access');
const paths = require('../../server/paths');
const upgradeSafety = require('../../server/services/upgrade-safety');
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
  app.use((req, _res, next) => {
    req.user = admin;
    req.access = req.headers['x-test-nonadmin'] ? { has: () => true, grants: [], can: () => true } : acc;
    next();
  });
  app.use('/api/recorders', require('../../server/routes/recorders')());
  app.use('/api/ingest', require('../../server/routes/ingest')(quiet));
  app.use('/api/upgrades', require('../../server/routes/upgrades')());
  app.use(errorHandler(quiet));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const call = async (method, url, body, extraHeaders = {}) => {
    const res = await fetch(`${base}${url}`, {
      method,
      headers: { ...extraHeaders, ...(body instanceof FormData ? {} : { 'Content-Type': 'application/json' }) },
      body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  let recorderId;
  let recorderToken;
  let packageId;
  let packagePath;
  const originalEvaluate = upgradeSafety.evaluate;
  try {
    const version = `900.0.${Date.now()}`;
    const unauthorized = new FormData();
    unauthorized.append('version', version);
    unauthorized.append('package', new Blob(['not a release']), 'release.zip');
    let response = await call('POST', '/upgrades/packages', unauthorized, { 'X-Test-NonAdmin': 'true' });
    check(response.status === 403, 'non-Administrators cannot upload upgrade packages');

    const form = new FormData();
    form.append('version', version);
    form.append('package', new Blob(['test release package']), 'release.zip');
    response = await call('POST', '/upgrades/packages', form);
    check(response.status === 201 && response.body.version === version, 'Administrator can upload a release package', JSON.stringify(response.body));
    packageId = response.body.id;
    const { rows: [pkg] } = await db.query('SELECT storage_key FROM recorder_upgrade_packages WHERE id = $1', [packageId]);
    if (pkg) packagePath = path.join(paths.upgradesDir(), pkg.storage_key);

    const name = `logger-upgrade-test-${Date.now().toString(36)}`;
    response = await call('POST', '/recorders', { role: 'logger', name, orgUnitId });
    if (response.status !== 201) throw new Error(`register logger: ${response.status} ${JSON.stringify(response.body)}`);
    recorderId = response.body.id;
    recorderToken = response.body.token;
    const instance = new Date().toISOString();
    await db.query(
      `UPDATE recorders SET enabled = true, mode = 'active', last_seen_at = now(),
         status = $2::jsonb WHERE id = $1`,
      [recorderId, JSON.stringify({ startedAt: instance, appVersion: '1.0.0', activeCalls: 0, spoolSessions: 0 })],
    );
    const safety = await upgradeSafety.evaluate(recorderId);
    check(!safety.safe && /free call slots/.test(safety.reason),
      'upgrade safety blocks loggers without spare recording capacity', safety.reason);
    response = await call('POST', '/upgrades/requests', {
      recorderId, packageId, reason: 'integration test',
    });
    check(response.status === 409 && /bootstrap/i.test(response.body.error || ''),
      'logger without the bootstrap agent cannot be queued for upgrade', response.body.error);
    const { rows: [unchanged] } = await db.query('SELECT mode FROM recorders WHERE id = $1', [recorderId]);
    const { rows: requests } = await db.query('SELECT id FROM recorder_upgrade_requests WHERE recorder_id = $1', [recorderId]);
    check(unchanged && unchanged.mode === 'active' && requests.length === 0,
      'rejected upgrade leaves logger in service and creates no job');

    await db.query(
      `UPDATE recorders SET status = status || '{"upgradeAgentVersion":1}'::jsonb WHERE id = $1`,
      [recorderId],
    );
    response = await call('POST', '/upgrades/requests', { recorderId, packageId, reason: 'integration test' });
    check(response.status === 409 && /updated.*bootstrap/i.test(response.body.error || ''),
      'legacy bootstrap cannot queue an upgrade', response.body.error);
    await db.query(
      `UPDATE recorders SET status = status || '{"upgradeAgentVersion":2}'::jsonb WHERE id = $1`,
      [recorderId],
    );
    response = await call('POST', '/upgrades/requests', { recorderId, packageId, reason: 'integration test' });
    check(response.status === 409 && /updated.*bootstrap/i.test(response.body.error || ''),
      'version-2 bootstrap cannot queue an upgrade', response.body.error);
    await db.query(
      `UPDATE recorders SET status = status || '{"upgradeAgentVersion":3}'::jsonb WHERE id = $1`,
      [recorderId],
    );
    upgradeSafety.evaluate = async () => ({ safe: true, targetCapacity: 500, capacityAfter: 500 });
    response = await call('POST', '/upgrades/requests', { recorderId, packageId, reason: 'integration test' });
    check(response.status === 202 && response.body.status === 'pending',
      'bootstrapped logger upgrade is queued', JSON.stringify(response.body));
    const legacyRequestId = response.body.id;
    const { rows: [draining] } = await db.query('SELECT mode FROM recorders WHERE id = $1', [recorderId]);
    check(draining && draining.mode === 'draining', 'queued upgrade drains the logger before delivery');

    response = await call('POST', '/ingest/heartbeat', {
      startedAt: instance, appVersion: '1.0.0', upgradeAgentVersion: 2, activeCalls: 0, spoolSessions: 0,
    }, { Authorization: `Bearer ${recorderToken}` });
    const { rows: [legacy] } = await db.query('SELECT status, error FROM recorder_upgrade_requests WHERE id = $1', [legacyRequestId]);
    check(response.status === 200 && !response.body.upgrade && legacy.status === 'failed' && /updated.*bootstrap/i.test(legacy.error),
      'queued upgrade fails safely if the logger reports a legacy bootstrap', JSON.stringify(legacy));
    await db.query(
      `UPDATE recorders SET mode = 'active', status = status || '{"upgradeAgentVersion":3}'::jsonb WHERE id = $1`,
      [recorderId],
    );
    response = await call('POST', '/upgrades/requests', { recorderId, packageId, reason: 'integration test retry' });
    if (response.status !== 202) throw new Error(`retry upgrade: ${response.status} ${JSON.stringify(response.body)}`);
    const requestId = response.body.id;

    upgradeSafety.evaluate = async () => ({ safe: false, reason: 'temporary capacity loss' });
    response = await call('POST', '/ingest/heartbeat', {
      startedAt: instance, appVersion: '1.0.0', upgradeAgentVersion: 3, activeCalls: 0, spoolSessions: 0,
    }, { Authorization: `Bearer ${recorderToken}` });
    const { rows: [deferred] } = await db.query(
      'SELECT status, error FROM recorder_upgrade_requests WHERE id = $1', [requestId],
    );
    check(response.status === 200 && !response.body.upgrade && deferred.status === 'pending' &&
      deferred.error === 'temporary capacity loss',
      'delivery is deferred and the safety reason is exposed when capacity changes', JSON.stringify(deferred));

    upgradeSafety.evaluate = async () => ({ safe: true, targetCapacity: 500, capacityAfter: 500 });
    response = await call('POST', '/ingest/heartbeat', {
      startedAt: instance, appVersion: '1.0.0', upgradeAgentVersion: 3, activeCalls: 0, spoolSessions: 0,
    }, { Authorization: `Bearer ${recorderToken}` });
    check(response.status === 200 && response.body.mode === 'maintenance' &&
      response.body.upgrade && response.body.upgrade.id === requestId,
      'upgrade is delivered only after the logger is empty and in maintenance', JSON.stringify(response.body));

    upgradeSafety.evaluate = async () => ({ safe: false, reason: 'router health changed' });
    response = await call('POST', `/ingest/upgrades/${requestId}/status`, { status: 'installing' }, {
      Authorization: `Bearer ${recorderToken}`,
    });
    check(response.status === 409 && /router health changed/.test(response.body.error || ''),
      'installation is blocked when the final safety recheck fails', response.body.error);

    upgradeSafety.evaluate = async () => ({ safe: true, targetCapacity: 500, capacityAfter: 500 });
    response = await call('POST', `/ingest/upgrades/${requestId}/status`, { status: 'installing' }, {
      Authorization: `Bearer ${recorderToken}`,
    });
    check(response.status === 200 && response.body.status === 'installing',
      'installation status is accepted after a fresh safety check', JSON.stringify(response.body));

    const newInstance = new Date(Date.now() + 1000).toISOString();
    response = await call('POST', '/ingest/heartbeat', {
      startedAt: newInstance, appVersion: version, upgradeAgentVersion: 3, activeCalls: 0, spoolSessions: 0,
    }, { Authorization: `Bearer ${recorderToken}` });
    if (response.status === 401) throw new Error('test heartbeat requires the registered logger token');
    const { rows: [healthy] } = await db.query(
      `SELECT q.status, r.mode FROM recorder_upgrade_requests q JOIN recorders r ON r.id = q.recorder_id
       WHERE q.id = $1`, [requestId],
    );
    check(response.status === 200 && response.body.mode === 'maintenance' &&
      response.body.upgradeHealthAccepted && response.body.upgradeHealthAccepted.id === requestId,
      'healthy version stays in maintenance until the installer confirms', JSON.stringify(response.body));
    check(healthy && healthy.status === 'installing' && healthy.mode === 'maintenance',
      'health acknowledgement does not prematurely complete the upgrade');
    response = await call('POST', '/ingest/heartbeat', {
      startedAt: newInstance, appVersion: version, upgradeAgentVersion: 3, activeCalls: 0, spoolSessions: 0,
      upgradeResult: { id: requestId, status: 'completed', version },
    }, { Authorization: `Bearer ${recorderToken}` });
    const { rows: [completed] } = await db.query(
      `SELECT q.status, r.mode FROM recorder_upgrade_requests q JOIN recorders r ON r.id = q.recorder_id
       WHERE q.id = $1`, [requestId],
    );
    check(response.status === 200 && response.body.upgradeResultAccepted && response.body.mode === 'active',
      'installer-confirmed completion returns the logger to service', JSON.stringify(response.body));
    check(completed && completed.status === 'completed' && completed.mode === 'active',
      'installer-confirmed version completes the job and activates the logger');
    response = await call('POST', '/ingest/heartbeat', {
      startedAt: newInstance, appVersion: version, upgradeAgentVersion: 3, activeCalls: 0, spoolSessions: 0,
    }, { Authorization: `Bearer ${recorderToken}` });
    check(response.status === 200 && response.body.upgradeHealthAccepted &&
      response.body.upgradeHealthAccepted.id === requestId,
    'health acknowledgement is repeated if the previous response was lost', JSON.stringify(response.body));
    const failedResult = { id: requestId, status: 'failed', version, error: 'installer rolled back after health' };
    response = await call('POST', '/ingest/heartbeat', {
      startedAt: newInstance, appVersion: '1.0.0', upgradeAgentVersion: 2, activeCalls: 1, spoolSessions: 1,
      upgradeResult: failedResult,
    }, { Authorization: `Bearer ${recorderToken}` });
    const { rows: [rolledBack] } = await db.query(
      `SELECT q.status, q.error, r.mode FROM recorder_upgrade_requests q JOIN recorders r ON r.id = q.recorder_id
       WHERE q.id = $1`, [requestId],
    );
    check(response.status === 200 && response.body.upgradeResultAccepted && response.body.mode === 'draining' &&
      rolledBack.status === 'failed' && /rolled back/.test(rolledBack.error) && rolledBack.mode === 'draining',
    'a late rollback corrects a completed job and drains the logger', JSON.stringify(rolledBack));
    response = await call('POST', '/ingest/heartbeat', {
      startedAt: newInstance, appVersion: '1.0.0', upgradeAgentVersion: 2, activeCalls: 1, spoolSessions: 1,
      upgradeResult: failedResult,
    }, { Authorization: `Bearer ${recorderToken}` });
    check(response.status === 200 && response.body.upgradeResultAccepted,
      'rollback acknowledgement is repeated if the previous response was lost', JSON.stringify(response.body));
  } finally {
    if (recorderId) await db.query('DELETE FROM recorders WHERE id = $1', [recorderId]);
    if (packageId) await db.query('DELETE FROM recorder_upgrade_packages WHERE id = $1', [packageId]);
    if (packagePath) fs.rmSync(packagePath, { force: true });
    upgradeSafety.evaluate = originalEvaluate;
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    await dbm.close();
  }
  process.exitCode = fails ? 1 : 0;
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
