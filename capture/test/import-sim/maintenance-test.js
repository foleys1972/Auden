#!/usr/bin/env node
'use strict';
/**
 * Lab test: the import server on Topology & maintenance — listed, drained by hand, returned, then drained and
 * restored by a scheduled maintenance window. Also prints the router co-location warnings.
 *   node test/import-sim/maintenance-test.js [--importer lab-importer-1]
 */
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const bcrypt = require(path.join(ROOT, 'node_modules/bcryptjs'));
const { Pool } = require(path.join(ROOT, 'node_modules/pg'));
const cfg = require(path.join(ROOT, 'server/config'));

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : d; };
const NAME = arg('importer', 'lab-importer-1');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (ok, label, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? ` — ${extra}` : ''}`); if (!ok) failures++; };

(async () => {
  const pool = new Pool({ connectionString: cfg.get('postgres.connectionString') });
  await pool.query("UPDATE users SET password_hash = $1, must_change_password = false, failed_logins = 0, locked_until = NULL WHERE username = 'smoketest'", [await bcrypt.hash('Smoke-test-password-123', 10)]);
  let ck = '';
  const call = async (m, u, b) => {
    const r = await fetch(`http://127.0.0.1:3040${u}`, { method: m, headers: { ...(b ? { 'Content-Type': 'application/json' } : {}), ...(ck ? { Cookie: ck } : {}) }, body: b ? JSON.stringify(b) : undefined });
    const sc = r.headers.get('set-cookie'); if (sc) ck = sc.split(';')[0];
    const data = await r.json().catch(() => null);
    if (r.status >= 400) throw new Error(`${m} ${u} → ${r.status} ${data && data.error}`);
    return data;
  };
  const node = async () => (await call('GET', '/api/topology')).importers.find((n) => n.name === NAME);
  const until = async (pred, ms, label) => {
    const end = Date.now() + ms;
    for (;;) {
      const n = await node();
      if (pred(n)) return n;
      if (Date.now() > end) { console.log(`  (gave up waiting for ${label}: mode ${n.mode})`); return n; }
      await sleep(3000);
    }
  };
  await call('POST', '/api/auth/login', { username: 'smoketest', password: 'Smoke-test-password-123' });

  const topo = await call('GET', '/api/topology');
  const imp = topo.importers.find((n) => n.name === NAME);
  check(!!imp && imp.online, 'Topology lists the import server, online', imp && `${(imp.imports || []).length} imports assigned`);
  check(Array.isArray(topo.colocation), 'Topology reports router co-location', `${topo.colocation.length} warning(s)`);
  topo.colocation.forEach((c) => console.log(`        ${c.message}`));
  if (imp.mode !== 'active') { await call('POST', `/api/recorders/${imp.id}/mode`, { mode: 'active' }); await sleep(2000); }

  const impact = await call('GET', `/api/recorders/${imp.id}/impact?mode=draining`);
  check(!impact.blocking && impact.warnings.some((w) => /Imports pause/.test(w)), 'drain impact explains that imports pause, not blocking');

  // manual drain → maintenance once idle and spool empty
  await call('POST', `/api/recorders/${imp.id}/mode`, { mode: 'draining', reason: 'lab test: manual drain' });
  let n = await until((x) => x.mode === 'maintenance', 120000, 'maintenance');
  check(n.mode === 'maintenance', 'manual drain: reaches maintenance by itself (no pass running, spool empty)');
  await call('POST', `/api/recorders/${imp.id}/mode`, { mode: 'active' });
  n = await node();
  check(n.mode === 'active', 'returned to service');

  // scheduled window: starts in ~5 s, lasts 70 s; the console checks windows every 30 s
  const starts = new Date(Date.now() + 5000);
  const ends = new Date(Date.now() + 75000);
  const w = await call('POST', '/api/maintenance-windows', { targetType: 'recorder', targetId: imp.id, startsAt: starts.toISOString(), endsAt: ends.toISOString(), reason: 'lab test: scheduled window' });
  const listed = (await call('GET', '/api/topology')).windows.find((x) => x.id === w.id);
  check(!!listed, 'window listed on Topology & maintenance');
  n = await until((x) => x.mode !== 'active', 60000, 'window start');
  check(n.mode === 'draining' || n.mode === 'maintenance', 'window start drains the import server', n.mode);
  n = await until((x) => x.mode === 'active', 120000, 'window end');
  check(n.mode === 'active', 'window end returns it to service');
  const { rows: audit } = await pool.query("SELECT action FROM audit_log WHERE target_type = 'recorder' AND target_id = $1 AND at > now() - interval '10 minutes' ORDER BY id", [String(imp.id)]);
  check(audit.some((a) => a.action === 'topology.window-started') && audit.some((a) => a.action === 'topology.window-ended'), 'window start and end are audited',
    [...new Set(audit.map((a) => a.action))].join(', '));
  await pool.end();
  console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
  process.exit(failures ? 1 : 0);
})().catch((err) => { console.error(err.message); process.exit(2); });
