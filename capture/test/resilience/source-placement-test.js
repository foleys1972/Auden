#!/usr/bin/env node
'use strict';

const assert = require('assert');
const dbModule = require('../../server/db');
const now = new Date();
const group = { id: 1, name: 'lab', redundancy: 'n_plus_1' };
const sources = [
  { group_id: 1, integration_id: 10, name: 'existing', type: 'sip' },
  { group_id: 1, integration_id: 11, name: 'new', type: 'sip' },
];
const nodes = [
  { id: 1, name: 'old logger', role: 'logger', group_id: 1, enabled: true, mode: 'active', last_seen_at: now, status: { sipAddress: '127.0.0.1:5001' }, max_sessions: 10 },
  { id: 2, name: 'new logger', role: 'logger', group_id: 1, enabled: true, mode: 'active', last_seen_at: now, status: { sipAddress: '127.0.0.1:5002' }, max_sessions: 10 },
  { id: 3, name: 'router', role: 'router', enabled: true, mode: 'active', last_seen_at: now, status: {} },
];
const endpoints = [
  { id: 20, integration_id: 10, address: '192.0.2.1', mode: 'active' },
  { id: 21, integration_id: 11, address: '203.0.113.0/24', mode: 'active' },
];
const legacy = [{ group_id: 1, integration_id: 10, endpoint_id: 20, address: '192.0.2.1', resolved: ['192.0.2.1'] }];
dbModule.db = () => ({
  query: async (sql) => {
    if (sql.includes('SELECT g.*, o.name AS org_unit_name')) return { rows: [group] };
    if (sql.includes('SELECT s.group_id, i.id AS integration_id')) return { rows: sources };
    if (sql.includes('SELECT r.id, r.name, r.role')) return { rows: nodes };
    if (sql.includes('SELECT e.id, e.integration_id, e.address, e.mode')) return { rows: endpoints };
    if (sql.includes('FROM source_admission_legacy')) return { rows: legacy };
    throw new Error(`unexpected query: ${sql}`);
  },
});
const topology = require('../../server/services/topology');
const quiet = { warn() {} };
const ack = (addresses) => ({ protocol: 1, allowAny: false, addresses });

(async () => {
  let view = await topology.placementView(quiet);
  assert.deepStrictEqual(view.sources.map((s) => s.match), ['192.0.2.1'], 'existing mapping remains during mixed-version rollout');
  assert.strictEqual(view.pendingSources[0].match, '203.0.113.0/24');
  nodes[2].status.sourceAdmissionProtocol = 1;
  nodes[1].status.sourceAdmission = ack(['203.0.113.0/24']);
  view = await topology.placementView(quiet);
  assert.strictEqual(view.sources.length, 1, 'one logger acknowledgement is insufficient');
  nodes[0].status.sourceAdmission = ack(['203.0.113.1']);
  view = await topology.placementView(quiet);
  assert.strictEqual(view.sources.length, 1, 'a single address cannot acknowledge a CIDR range');
  nodes[0].status.sourceAdmission = ack(['203.0.113.0/24']);
  view = await topology.placementView(quiet);
  assert.strictEqual(view.pendingSources.length, 0);
  assert.deepStrictEqual(view.sources[1], { match: '203.0.113.0/24', integrationId: 11, groupId: 1, maintenance: false, sourceAdmission: 1 });
  nodes[2].last_seen_at = new Date(Date.now() - 30000);
  view = await topology.placementView(quiet);
  assert.deepStrictEqual(view.sources.map((s) => s.match), ['192.0.2.1'], 'stale router blocks new mapping but not legacy mapping');
  console.log('source placement checks passed');
})().catch((err) => { console.error(err); process.exitCode = 1; });
