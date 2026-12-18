#!/usr/bin/env node
'use strict';
/**
 * Two calls between the same parties archived at the same moment both count the parties' identities
 * as "seen". Written in party order, call A (1234 → 1236) and call B (1236 → 1234) lock the same two rows
 * in opposite orders and deadlock. recordSightings writes them in one fixed order, so they can't.
 * Runs against the real database inside transactions that are rolled back.
 *
 *   node test/resilience/sightings-deadlock.js
 */
process.chdir(require('path').join(__dirname, '..', '..'));
const dbm = require('../../server/db');
const identities = require('../../server/services/identities');

const log = { info() {}, warn() {}, error() {}, debug() {} };
let fails = 0;
const check = (ok, label, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra !== '' ? ` — ${extra}` : ''}`); if (!ok) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const X = 'deadlock-test-x';
const Y = 'deadlock-test-y';

const upsert = (c, iid, v) => c.query(
  `INSERT INTO identity_sightings (integration_id, kind, value, value_norm) VALUES ($1,'extension',$2,$2)
   ON CONFLICT (integration_id, kind, value_norm) DO UPDATE SET last_seen = now(), calls = identity_sightings.calls + 1`, [iid, v],
);

/** Two transactions write X and Y in opposite orders, the way two calls between the same parties do. */
async function race(iid, writeA, writeB) {
  const [a, b] = [await dbm.db().connect(), await dbm.db().connect()];
  try {
    await a.query('BEGIN');
    await b.query('BEGIN');
    await a.query("SET LOCAL lock_timeout = '5s'");
    await b.query("SET LOCAL lock_timeout = '5s'");
    // each side ends its own transaction as soon as its writes are done, as an upload commits (rolled back here)
    const run = async (c, write) => { try { await write(c, iid); } finally { await c.query('ROLLBACK').catch(() => {}); } };
    const r = await Promise.allSettled([run(a, writeA), (async () => { await sleep(150); return run(b, writeB); })()]);
    return r.map((x) => (x.status === 'fulfilled' ? 'ok' : (x.reason.code === '40P01' ? 'deadlock' : x.reason.message)));
  } finally {
    await a.query('ROLLBACK').catch(() => {});
    await b.query('ROLLBACK').catch(() => {});
    a.release();
    b.release();
  }
}

(async () => {
  await dbm.open(log);
  const { rows: [i] } = await dbm.db().query('SELECT id FROM integrations ORDER BY id LIMIT 1');
  // both rows exist beforehand (parties seen on earlier calls); they are removed again at the end
  await upsert(dbm.db(), i.id, X);
  await upsert(dbm.db(), i.id, Y);
  try {
    // the old way: each call writes its parties in its own order, with a pause between them
    const old = await race(i.id,
      async (c) => { await upsert(c, i.id, X); await sleep(400); await upsert(c, i.id, Y); },
      async (c) => { await upsert(c, i.id, Y); await sleep(400); await upsert(c, i.id, X); });
    check(old.includes('deadlock'), 'the old write order deadlocks (the test can see the problem)', old.join(', '));

    // the fix: same opposite party orders, written through recordSightings, with the same pause after each write
    const slow = (c) => ({ query: async (...q) => { const r = await c.query(...q); await sleep(400); return r; } });
    const fixed = await race(i.id,
      async (c) => identities.recordSightings(slow(c), i.id, [{ kind: 'extension', value: X }, { kind: 'extension', value: Y }]),
      async (c) => identities.recordSightings(slow(c), i.id, [{ kind: 'extension', value: Y }, { kind: 'extension', value: X }]));
    check(fixed.every((x) => x === 'ok'), 'recordSightings: two calls in opposite orders both succeed', fixed.join(', '));
  } finally {
    await dbm.db().query('DELETE FROM identity_sightings WHERE integration_id = $1 AND value_norm = ANY($2)', [i.id, [X, Y]]);
  }
  console.log(fails ? `\n${fails} failed` : '\nall passed');
  process.exit(fails ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(2); });
