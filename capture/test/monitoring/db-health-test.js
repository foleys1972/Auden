'use strict';
// node test/monitoring/db-health-test.js: the database check's states, with a stand-in pool (no database needed)
const assert = require('assert');
const path = require('path');

let mode = 'ok';
const fakePool = {
  options: { connectionString: 'postgresql://user:secret@db.example:5433/siprec', max: 20 },
  totalCount: 3, idleCount: 2, waitingCount: 0,
  async query(sql) {
    if (mode === 'down') throw new Error('connect ECONNREFUSED 127.0.0.1:5433');
    if (mode === 'slow') await new Promise((r) => setTimeout(r, 600));
    if (/server_version/.test(sql)) return { rows: [{ version: '16.4', uptime_s: 3600, size_bytes: 1048576, connections: 7, max_connections: 100, read_only: false }] };
    return { rows: [{ '?column?': 1 }] };
  },
};
require.cache[path.resolve(__dirname, '../../server/db.js')] = { exports: { db: () => fakePool } };
const h = require('../../server/services/db-health');

(async () => {
  await h.check();
  let v = h.view();
  assert.strictEqual(v.state, 'ok');
  assert.deepStrictEqual(v.target, { host: 'db.example', port: 5433, database: 'siprec' });
  assert.ok(!JSON.stringify(v).includes('secret'), 'credentials must never be shown');
  assert.strictEqual(v.server.connections, 7);
  assert.strictEqual(v.pool.size - v.pool.idle, 1);
  assert.deepStrictEqual(v.rag, { status: 'green', reasons: [] });

  fakePool.waitingCount = 2;
  await h.check();
  v = h.view();
  assert.strictEqual(v.state, 'slow', 'requests queued for a connection count as slow');
  assert.ok(v.slowSince);
  assert.strictEqual(v.rag.status, 'amber');
  fakePool.waitingCount = 0;

  mode = 'slow';
  await h.check();
  assert.strictEqual(h.view().state, 'slow');

  mode = 'down';
  await h.check();
  await h.check();
  v = h.view();
  assert.strictEqual(v.state, 'down');
  assert.strictEqual(v.failures, 2);
  assert.match(v.error, /ECONNREFUSED/);
  assert.ok(v.downSince);
  assert.strictEqual(v.slowSince, null);
  assert.strictEqual(v.rag.status, 'red');
  assert.match(v.rag.reasons[0], /Not reachable/);

  mode = 'ok';
  await h.check();
  v = h.view();
  assert.strictEqual(v.state, 'ok');
  assert.strictEqual(v.downSince, null);
  assert.ok(v.recentOutage && v.recentOutage.seconds >= 0 && /ECONNREFUSED/.test(v.recentOutage.error), 'a recovered outage is remembered');
  assert.strictEqual(v.rag.status, 'amber', 'amber for 15 minutes after an outage');
  console.log('ok - db-health');
})().catch((e) => { console.error('not ok - db-health', e); process.exit(1); });
