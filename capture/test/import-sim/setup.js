#!/usr/bin/env node
'use strict';
/**
 * Lab setup for the import server against the simulator (test/import-sim/sim.js):
 *  - registers import server "lab-importer-1" (or rotates its token) and writes importer/importer.json
 *  - creates Zoom, Genesys Cloud, Microsoft Teams (chat) and Bloomberg integrations pointing at the simulator,
 *    assigns them to the import server and enables them
 *  - maps one simulator user per platform to an existing trader, so ownership and participants resolve
 *
 *   node test/import-sim/setup.js [--console http://127.0.0.1:3040] [--sim http://127.0.0.1:8790]
 *
 * Signs in as the lab "smoketest" admin (its password is reset to a known lab value). Lab only.
 */
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const bcrypt = require(path.join(ROOT, 'node_modules/bcryptjs'));
const { Pool } = require(path.join(ROOT, 'node_modules/pg'));
const cfg = require(path.join(ROOT, 'server/config'));

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : d; };
const CONSOLE = arg('console', 'http://127.0.0.1:3040');
const SIM = arg('sim', 'http://127.0.0.1:8790');
const USER = 'smoketest';
const PASS = 'Smoke-test-password-123';

(async () => {
  const pool = new Pool({ connectionString: cfg.get('postgres.connectionString') });
  await pool.query("UPDATE users SET active = true, password_hash = $1, must_change_password = false, failed_logins = 0, locked_until = NULL WHERE username = $2",
    [await bcrypt.hash(PASS, 10), USER]);
  let ck = '';
  const call = async (m, u, b) => {
    const r = await fetch(`${CONSOLE}${u}`, { method: m, headers: { ...(b ? { 'Content-Type': 'application/json' } : {}), ...(ck ? { Cookie: ck } : {}) }, body: b ? JSON.stringify(b) : undefined });
    const sc = r.headers.get('set-cookie'); if (sc) ck = sc.split(';')[0];
    const data = await r.json().catch(() => null);
    if (r.status >= 400) throw new Error(`${m} ${u} → ${r.status} ${data && data.error}`);
    return data;
  };
  await call('POST', '/api/auth/login', { username: USER, password: PASS });
  const root = (await pool.query('SELECT id FROM org_units WHERE parent_id IS NULL')).rows[0].id;

  // import server
  let imp = (await call('GET', '/api/recorders')).recorders.find((r) => r.name === 'lab-importer-1');
  let token;
  if (imp) token = (await call('POST', `/api/recorders/${imp.id}/rotate-token`)).token;
  else { const r = await call('POST', '/api/recorders', { name: 'lab-importer-1', role: 'importer', orgUnitId: root }); token = r.token; imp = { id: r.id }; }
  const impCfg = path.join(ROOT, 'importer', 'importer.json');
  fs.writeFileSync(impCfg, JSON.stringify({ consoleUrl: CONSOLE, token, spoolDir: 'spool', maxParallel: 2 }, null, 2));
  console.log(`import server lab-importer-1 (id ${imp.id}) → ${impCfg}`);

  // integrations
  const feed = path.join(__dirname, 'bloomberg-feed');
  const wanted = [
    { name: 'Lab Zoom (simulator)', type: 'zoom', config: { accountId: 'lab-account', clientId: 'lab-client', apiBase: `${SIM}/zoom/v2`, loginBase: `${SIM}/zoom`, pollSeconds: 60 }, secrets: { clientSecret: 'lab-secret' } },
    { name: 'Lab Genesys (simulator)', type: 'genesys_cloud', config: { clientId: 'lab-client', apiBase: `${SIM}/genesys/api`, loginBase: `${SIM}/genesys/login`, pollSeconds: 60 }, secrets: { clientSecret: 'lab-secret' } },
    { name: 'Lab Teams chat (simulator)', type: 'ms_teams', config: { tenantId: 'lab-tenant', clientId: 'lab-client', importChats: true, monitoredUsers: ['trader1@lab.example'], channelTeams: ['team-1'], apiBase: `${SIM}/graph/v1.0`, loginBase: `${SIM}/graph/login`, pollSeconds: 60 }, secrets: { clientSecret: 'lab-secret' } },
    { name: 'Lab Bloomberg (simulator)', type: 'bloomberg', config: { firmNumber: '12345', dropFolder: feed, pollSeconds: 60 }, secrets: {} },
  ];
  const have = (await call('GET', '/api/integrations')).integrations;
  const ids = {};
  for (const w of wanted) {
    const ex = have.find((i) => i.name === w.name);
    if (ex) {
      await call('PATCH', `/api/integrations/${ex.id}`, { config: w.config, secrets: w.secrets, importerId: imp.id, enabled: true });
      ids[w.type] = ex.id;
    } else {
      const r = await call('POST', '/api/integrations', { ...w, orgUnitId: root, enabled: true, importerId: imp.id });
      ids[w.type] = r.id;
    }
    console.log(`integration ${w.name} (id ${ids[w.type]}) → assigned to lab-importer-1`);
  }

  // identities: one simulator user per platform → an existing trader
  const traders = (await call('GET', '/api/org/traders')).traders.filter((t) => t.active && !t.left_at);
  if (traders.length < 4) throw new Error('need at least 4 active traders (run the demo seeder)');
  const maps = [
    [ids.zoom, traders[0], 'email', 'alice@lab.example'],
    [ids.zoom, traders[1], 'email', 'bob@lab.example'],
    [ids.genesys_cloud, traders[2], 'userId', 'g-agent-1'],
    [ids.ms_teams, traders[3], 'upn', 'trader1@lab.example'],
    [ids.bloomberg, traders[0], 'login', 'HTRADER1'],
  ];
  for (const [iid, t, kind, value] of maps) {
    try {
      await call('POST', `/api/integrations/${iid}/identities`, { traderId: t.id, kind, value, validFrom: '2026-01-01T00:00:00Z' });
      console.log(`mapped ${kind}=${value} → ${t.display_name}`);
    } catch (err) {
      if (/Already assigned/.test(err.message)) console.log(`already mapped ${kind}=${value}`); else throw err;
    }
  }
  await pool.end();
})().catch((err) => { console.error(err.message); process.exit(1); });
