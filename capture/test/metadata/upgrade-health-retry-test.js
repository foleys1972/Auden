#!/usr/bin/env node
'use strict';

const assert = require('assert');
const db = require('../../server/db');
const originalTx = db.tx;
const job = { id: 8, status: 'completed', requested_instance: 'old', version: '2.0.0' };

db.tx = async (fn) => fn({
  query: async (sql) => {
    if (sql.includes('FROM recorder_upgrade_requests')) {
      const selected = { id: job.id, requested_instance: job.requested_instance, version: job.version };
      if (sql.includes('q.status,')) selected.status = job.status;
      return { rows: [selected] };
    }
    if (sql.includes('FROM recorders')) return { rows: [{ mode: 'active' }] };
    throw new Error(`Unexpected query: ${sql}`);
  },
});
const { applyUpgradeHealth } = require('../../server/routes/ingest');
db.tx = originalTx;

(async () => {
  const result = await applyUpgradeHealth({ id: 1, role: 'logger' }, {
    appVersion: '2.0.0', startedAt: 'new', upgradeAgentVersion: 2, activeCalls: 0, spoolSessions: 0,
  });
  assert.deepStrictEqual(result, { id: 8, version: '2.0.0' });
  const busy = await applyUpgradeHealth({ id: 1, role: 'logger' }, {
    appVersion: '2.0.0', startedAt: 'new', upgradeAgentVersion: 1, activeCalls: 1, spoolSessions: 1,
  });
  assert.deepStrictEqual(busy, { id: 8, version: '2.0.0' });
  job.status = 'installing';
  const notYetHealthy = await applyUpgradeHealth({ id: 1, role: 'logger' }, {
    appVersion: '2.0.0', startedAt: 'new', upgradeAgentVersion: 1, activeCalls: 1, spoolSessions: 1,
  });
  assert.strictEqual(notYetHealthy, null);
  console.log('PASS upgrade health acknowledgement is retried after a lost response');
})().catch((err) => { console.error(err); process.exitCode = 1; });
