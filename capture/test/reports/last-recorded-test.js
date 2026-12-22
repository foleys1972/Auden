'use strict';
// node test/reports/last-recorded-test.js: the last-recorded report's states, with a stand-in database
const assert = require('assert');
const path = require('path');

const day = 86400000;
const ago = (d) => new Date(Date.now() - d * day);
const fake = {
  async query(sql) {
    if (/FROM traders t/.test(sql)) {
      return { rows: [
        { id: 1, display_name: 'Alex Morgan', login: 'amorgan', active: true, org_unit_name: 'Rates' },
        { id: 2, display_name: 'Bea Clarke', login: 'bclarke', active: true, org_unit_name: 'Rates' },
        { id: 3, display_name: 'Chen Li', login: 'cli', active: true, org_unit_name: 'Credit' },
      ] };
    }
    if (/DISTINCT ON/.test(sql)) {
      return { rows: [
        { trader_id: 1, k: 'siprec', id: 10, start_time: ago(0.1), status: 'archived' },
        { trader_id: 1, k: 'teams_chat', id: 11, start_time: ago(1), status: 'archived' },
        { trader_id: 2, k: 'siprec', id: 20, start_time: ago(30), status: 'purged' },
      ] };
    }
    if (/trader_identities/.test(sql)) {
      return { rows: [{ trader_id: 1, k: 'siprec' }, { trader_id: 2, k: 'siprec' }, { trader_id: 2, k: 'teams_chat' }, { trader_id: 3, k: 'siprec' }] };
    }
    throw new Error(`unexpected query ${sql.slice(0, 40)}`);
  },
};
require.cache[path.resolve(__dirname, '../../server/db.js')] = { exports: { db: () => fake } };
require.cache[path.resolve(__dirname, '../../server/services/org.js')] = { exports: { subtreeIds: async () => [1] } };
const lr = require('../../server/services/last-recorded');
const access = { units: () => [1] };

(async () => {
  const rep = await lr.report(access, { staleDays: '7' });
  assert.deepStrictEqual(rep.columns.map((c) => c.key), ['siprec', 'teams_chat']);
  const [a, b, c] = rep.rows;
  assert.strictEqual(a.status, 'ok');
  assert.strictEqual(a.last.recordingId, 10, 'newest across types');
  assert.strictEqual(a.cells.teams_chat.state, 'ok');
  assert.strictEqual(b.status, 'gap', 'recorded on SIPREC but mapped for Teams chat and never recorded there');
  assert.strictEqual(b.cells.siprec.state, 'stale');
  assert.strictEqual(b.cells.siprec.purged, true);
  assert.deepStrictEqual(b.cells.teams_chat, { state: 'never' });
  assert.strictEqual(c.status, 'never');
  assert.strictEqual(c.last, null);
  assert.deepStrictEqual(rep.totals, { people: 3, ok: 1, stale: 0, gap: 1, never: 1 });
  assert.strictEqual((await lr.report(access, { show: 'never' })).rows.length, 1);
  assert.strictEqual((await lr.report(access, { q: 'credit' })).rows[0].name, 'Chen Li');
  assert.strictEqual((await lr.report(access, { staleDays: '60' })).rows[1].cells.siprec.state, 'ok');
  console.log('ok - last-recorded');
})().catch((e) => { console.error('not ok - last-recorded', e); process.exit(1); });
