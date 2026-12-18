#!/usr/bin/env node
'use strict';
/**
 * Calls-per-logger pool setting, console side: the console's limit for each logger, and the
 * limit routers are given, against the real database. Changes run in a transaction that is
 * rolled back, so nothing in the console changes (opening the database applies migrations).
 *
 *   node test/resilience/pool-limit.js
 */
process.chdir(require('path').join(__dirname, '..', '..'));
const dbm = require('../../server/db');
const topology = require('../../server/services/topology');

const log = { info() {}, warn() {}, error() {}, debug() {} };
let fails = 0;
const check = (ok, label, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra !== '' ? ` — ${extra}` : ''}`); if (!ok) fails++; };

(async () => {
  await dbm.open(log);
  const { rows: [col] } = await dbm.db().query("SELECT data_type FROM information_schema.columns WHERE table_name = 'recording_groups' AND column_name = 'max_calls_per_logger'");
  check(!!col, 'migration: recording groups have a calls-per-logger column');

  // pure rules
  const n = (max, pool, ports) => ({ max_sessions: max, group_max_calls: pool, status: ports ? { portCapacity: ports } : {} });
  check(topology.limit(n(500, null, null)) === 500 && topology.limitSource(n(500, null, null)) === 'logger', 'no pool limit: the logger\'s own limit applies');
  check(topology.limit(n(500, 120, 250)) === 120 && topology.limitSource(n(500, 120, 250)) === 'pool', 'pool limit below the logger\'s own: the pool decides');
  check(topology.limit(n(80, 120, 250)) === 80 && topology.limitSource(n(80, 120, 250)) === 'logger', 'a logger\'s own lower limit still wins');
  check(topology.limit(n(500, 120, 50)) === 50 && topology.limitSource(n(500, 120, 50)) === 'ports', 'a port range that holds fewer calls caps both');
  check(topology.consoleLimit(n(500, 120, 50)) === 120, 'what the console tells the logger leaves the port cap to the logger');
  const warn = topology.portWarnings([{ id: 1, name: 'x', role: 'logger', enabled: true, max_sessions: 500, group_max_calls: 120, status: { portCapacity: 50, rtpPorts: '45000-45200' } }]);
  check(warn.length === 1 && /pool's calls-per-logger setting of 120/.test(warn[0].message) && /480 ports/.test(warn[0].message), 'port warning names the pool setting and the ports it needs', warn[0] && warn[0].message);

  // against the database, rolled back
  const { rows: [before] } = await dbm.db().query("SELECT coalesce(string_agg(id || ':' || coalesce(max_calls_per_logger::text, '-'), ',' ORDER BY id), '') s FROM recording_groups");
  const c = await dbm.db().connect();
  try {
    await c.query('BEGIN');
    const { rows: [g] } = await c.query("SELECT g.id, g.name FROM recording_groups g WHERE EXISTS (SELECT 1 FROM recorders r WHERE r.group_id = g.id AND r.role = 'logger') ORDER BY g.id LIMIT 1");
    await c.query('UPDATE recording_groups SET max_calls_per_logger = 7 WHERE id = $1', [g.id]);
    const { nodes } = await topology.loadAll(c);
    const members = nodes.filter((x) => x.role === 'logger' && String(x.group_id) === String(g.id));
    check(members.length > 0 && members.every((x) => Number(x.group_max_calls) === 7), `loadAll gives every logger in "${g.name}" its pool limit`, `${members.length} logger(s)`);
    check(members.every((x) => topology.limit(x) <= 7), 'their effective limit is at most the pool limit', members.map((x) => `${x.name} ${topology.limit(x)}`).join(', '));
    const { rows: [auth] } = await c.query('SELECT r.*, g.max_calls_per_logger AS group_max_calls FROM recorders r LEFT JOIN recording_groups g ON g.id = r.group_id WHERE r.id = $1', [members[0].id]);
    check(topology.consoleLimit(auth) === Math.min(auth.max_sessions, 7), 'the limit sent to the logger in its config and heartbeat replies includes the pool limit', topology.consoleLimit(auth));
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
  const { rows: [after] } = await dbm.db().query("SELECT coalesce(string_agg(id || ':' || coalesce(max_calls_per_logger::text, '-'), ',' ORDER BY id), '') s FROM recording_groups");
  check(after.s === before.s, 'nothing was changed in the console', after.s);
  console.log(fails ? `\n${fails} failed` : '\nall passed');
  process.exit(fails ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(2); });
