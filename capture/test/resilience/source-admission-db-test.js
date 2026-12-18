#!/usr/bin/env node
'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const { Client } = require('pg');
const { ConsoleClient } = require('../../common/console-client');
const { SourceRefresh } = require('../../recorder/lib/source-refresh');

const url = new URL(process.env.SIPREC_SOURCE_TEST_DATABASE_URL || 'postgres://invalid/');
if (url.hostname !== '127.0.0.1' || url.port !== '55441' || url.pathname !== '/siprec_source_admission_test') {
  throw new Error('This test requires the dedicated temporary source-admission database on 127.0.0.1:55441');
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'siprec-source-db-'));
const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const migrationDir = path.join(__dirname, '..', '..', 'server', 'migrations');
const seed = new Client({ connectionString: url.toString() });
let server;
let dbm;

(async () => {
  try {
    await seed.connect();
    const existing = await seed.query("SELECT to_regclass('public.console_migrations') AS name");
    if (existing.rows[0].name) throw new Error('refusing to run against a non-empty database');
    await seed.query('CREATE TABLE console_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())');
    for (const file of fs.readdirSync(migrationDir).filter((f) => /^\d+_.+\.sql$/.test(f) && f < '043_').sort()) {
      await seed.query('BEGIN');
      try {
        await seed.query(fs.readFileSync(path.join(migrationDir, file), 'utf8'));
        await seed.query('INSERT INTO console_migrations (name) VALUES ($1)', [file]);
        await seed.query('COMMIT');
      } catch (err) {
        await seed.query('ROLLBACK');
        throw new Error(`${file}: ${err.message}`);
      }
    }
    const org = (await seed.query("INSERT INTO org_units (type,name) VALUES ('firm','isolated') RETURNING id")).rows[0].id;
    const group = (await seed.query("INSERT INTO recording_groups (name,org_unit_id) VALUES ('isolated',$1) RETURNING id", [org])).rows[0].id;
    const integration = (await seed.query("INSERT INTO integrations (type,name,org_unit_id) VALUES ('sip','existing',$1) RETURNING id", [org])).rows[0].id;
    const endpoint = (await seed.query("INSERT INTO integration_endpoints (integration_id,name,address) VALUES ($1,'existing','192.0.2.1') RETURNING id", [integration])).rows[0].id;
    const disabledEndpoint = (await seed.query("INSERT INTO integration_endpoints (integration_id,name,address) VALUES ($1,'disabled-later','192.0.2.3') RETURNING id", [integration])).rows[0].id;
    await seed.query("INSERT INTO integration_endpoints (integration_id,name,address) VALUES ($1,'removed-later','192.0.2.4')", [integration]);
    await seed.query('INSERT INTO recording_group_sources (group_id,integration_id) VALUES ($1,$2)', [group, integration]);
    const recording = (await seed.query(
      "INSERT INTO recordings (org_unit_id,start_time,retention_days,retention_until) VALUES ($1,now(),1825,now()+interval '5 years') RETURNING id", [org],
    )).rows[0].id;
    const makeNode = async (name, role, port) => {
      const { rows: [node] } = await seed.query(
        'INSERT INTO recorders (name,org_unit_id,role,group_id,token_hash,token_hint,last_seen_at,status) VALUES ($1,$2,$3,$4,$5,$6,now(),$7) RETURNING id',
        [name, org, role, role === 'logger' ? group : null, '0'.repeat(64), 'test', { sipAddress: `127.0.0.1:${port}` }],
      );
      const token = `rec_${node.id}_${'a'.repeat(24)}`;
      await seed.query('UPDATE recorders SET token_hash=$2 WHERE id=$1', [node.id, crypto.createHash('sha256').update(token).digest('hex')]);
      return { id: Number(node.id), token, port };
    };
    const a = await makeNode('a', 'logger', 6001);
    const b = await makeNode('b', 'logger', 6002);
    const router = await makeNode('router', 'router', 6003);
    await seed.end();

    process.env.DATABASE_URL = url.toString();
    dbm = require('../../server/db');
    await dbm.open(quiet);
    const db = dbm.db();
    const topology = require('../../server/services/topology');
    const baseline = (await db.query('SELECT resolved FROM source_admission_legacy WHERE endpoint_id=$1', [endpoint])).rows[0];
    assert.deepStrictEqual(baseline.resolved, ['192.0.2.1']);
    assert.strictEqual((await db.query('SELECT COUNT(*)::int AS n FROM recordings WHERE id=$1', [recording])).rows[0].n, 1, 'migration preserves existing recordings');
    let view = await topology.placementView(quiet);
    assert.ok(view.sources.some((s) => s.match === '192.0.2.1'), 'legacy mapping remains during rollout');

    const newIntegration = (await db.query("INSERT INTO integrations (type,name,org_unit_id) VALUES ('sip','new',$1) RETURNING id", [org])).rows[0].id;
    await db.query("INSERT INTO integration_endpoints (integration_id,name,address) VALUES ($1,'new','203.0.113.42')", [newIntegration]);
    await db.query('INSERT INTO recording_group_sources (group_id,integration_id) VALUES ($1,$2)', [group, newIntegration]);
    view = await topology.placementView(quiet);
    assert.ok(view.pendingSources.some((s) => s.match === '203.0.113.42'));
    assert.ok(!view.sources.some((s) => s.match === '203.0.113.42'));

    const app = express();
    app.use('/api/ingest', require('../../server/routes/ingest')(quiet));
    app.use(require('../../server/http').errorHandler(quiet));
    server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const routerClient = new ConsoleClient({ consoleUrl: base, token: router.token });
    const ca = new ConsoleClient({ consoleUrl: base, token: a.token });
    const cb = new ConsoleClient({ consoleUrl: base, token: b.token });
    await routerClient.heartbeat({ sourceAdmissionProtocol: 1, sipAddress: `127.0.0.1:${router.port}`, startedAt: new Date().toISOString() });
    const configs = await Promise.all([ca.config(), cb.config()]);
    assert.ok(configs.every((c) => c.sourceAdmissionProtocol === 1 && c.allowedSources.includes('203.0.113.42')));
    const init = (node, client) => {
      const cfg = { allowedSbcAddresses: [], allowAnySource: false };
      return new SourceRefresh({ client, cfg, local: {}, recorderId: node.id, log: quiet, stateFile: path.join(tmp, `${node.id}.json`) });
    };
    const ra = init(a, ca);
    const rb = init(b, cb);
    await ra.refresh();
    await ca.heartbeat({ sourceAdmission: ra.acknowledgement(), sipAddress: `127.0.0.1:${a.port}`, startedAt: new Date().toISOString() });
    view = await topology.placementView(quiet);
    assert.ok(view.pendingSources.some((s) => s.match === '203.0.113.42'), 'one acknowledgement does not publish the source');
    await rb.refresh();
    await cb.heartbeat({ sourceAdmission: rb.acknowledgement(), sipAddress: `127.0.0.1:${b.port}`, startedAt: new Date().toISOString() });
    view = await topology.placementView(quiet);
    assert.ok(view.sources.some((s) => s.match === '203.0.113.42' && s.sourceAdmission === 1), 'source is published with proof required after both acknowledgements');

    await dbm.close();
    await dbm.open(quiet);
    const reopened = dbm.db();
    assert.deepStrictEqual((await reopened.query('SELECT resolved FROM source_admission_legacy WHERE endpoint_id=$1', [endpoint])).rows[0].resolved,
      ['192.0.2.1'], 'restart preserves the original compatibility baseline');
    await reopened.query('UPDATE integration_endpoints SET enabled=false WHERE id=$1', [disabledEndpoint]);
    assert.strictEqual((await reopened.query('SELECT COUNT(*)::int AS n FROM source_admission_legacy WHERE endpoint_id=$1', [disabledEndpoint])).rows[0].n, 0,
      'disabling a legacy endpoint removes its compatibility exemption');
    await reopened.query('UPDATE integration_endpoints SET enabled=true WHERE id=$1', [disabledEndpoint]);
    view = await topology.placementView(quiet);
    assert.ok(view.sources.some((s) => s.match === '192.0.2.3' && s.sourceAdmission === 1),
      'a re-enabled endpoint uses its existing acknowledgements but requires per-call proof');
    await reopened.query("UPDATE integration_endpoints SET address='192.0.2.2' WHERE id=$1", [endpoint]);
    assert.strictEqual((await reopened.query('SELECT COUNT(*)::int AS n FROM source_admission_legacy WHERE endpoint_id=$1', [endpoint])).rows[0].n, 0,
      'changing a legacy address removes its compatibility exemption');
    view = await topology.placementView(quiet);
    assert.ok(view.pendingSources.some((s) => s.match === '192.0.2.2'));
    assert.strictEqual((await reopened.query('SELECT COUNT(*)::int AS n FROM source_admission_legacy WHERE integration_id=$1', [integration])).rows[0].n, 1);
    await reopened.query('DELETE FROM recording_group_sources WHERE group_id=$1 AND integration_id=$2', [group, integration]);
    assert.strictEqual((await reopened.query('SELECT COUNT(*)::int AS n FROM source_admission_legacy WHERE integration_id=$1', [integration])).rows[0].n, 0,
      'deleting a group association removes its compatibility exemptions');
    const dns = require('dns').promises;
    const lookup = dns.lookup;
    dns.lookup = async () => { throw new Error('simulated DNS failure'); };
    try {
      await assert.rejects(topology.resolveAddresses(['unresolvable.invalid'], quiet, { strict: true }), /could not resolve/);
    } finally {
      dns.lookup = lookup;
    }
    console.log('isolated database migration and source admission checks passed');
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (dbm) await dbm.close();
    await seed.end().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})().catch((err) => { console.error(err); process.exitCode = 1; });
