#!/usr/bin/env node
'use strict';
/**
 * A person leaves and someone else takes over their extension (Organisation → person → Record leaver), against the
 * real database through the console's own routes:
 *   - the leaver's extension and device end at the leaving date; the successor holds them from that moment
 *   - a call on the extension before the leaving date resolves to the leaver, one after it to the successor
 *   - the successor's empty profile extension is filled in from the leaver's
 *   - without a successor the identities just end (as before); a leaver cannot be chosen as a successor
 * Creates two temporary people and their mappings and removes them afterwards (the audit entries stay: the
 * audit log is append-only).
 *
 *   node test/metadata/leaver-handover-test.js
 */
process.chdir(require('path').join(__dirname, '..', '..'));
const express = require('express');
const dbm = require('../../server/db');
const access = require('../../server/services/access');
const identities = require('../../server/services/identities');
const { errorHandler } = require('../../server/http');

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
let fails = 0;
const check = (ok, label, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra !== '' ? ` — ${extra}` : ''}`); if (!ok) fails++; };

(async () => {
  await dbm.open(quiet);
  const db = dbm.db();
  const { rows: [user] } = await db.query("SELECT * FROM users WHERE username = 'smoketest'");
  const app = express();
  app.use(express.json());
  app.use(async (req, res, next) => { req.user = user; req.access = await access.load(user.id); next(); });
  app.use('/api/org', require('../../server/routes/org')());
  app.use(errorHandler(quiet));
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const post = async (p, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/org${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };

  const tag = `zz-leaver-test-${Date.now()}`;
  const ext = `9${String(Date.now()).slice(-6)}`;
  const { rows: [integ] } = await db.query("SELECT * FROM integrations WHERE type = 'cisco_cucm' ORDER BY id LIMIT 1");
  const person = async (n, extension) => (await db.query('INSERT INTO traders (org_unit_id, login, display_name, extension) VALUES (1, $1, $2, $3) RETURNING *', [`${tag}-${n}`, `Test ${n}`, extension])).rows[0];
  const leaver = await person('leaver', ext);
  const successor = await person('successor', null);
  const third = await person('third', null);
  const t0 = new Date(Date.now() - 3 * 3600 * 1000);
  const leftAt = new Date(Date.now() - 3600 * 1000);
  const made = [];
  try {
    await dbm.tx(async (c) => {
      made.push(await identities.create(c, { integration: integ, traderId: leaver.id, kind: 'extension', value: ext, validFrom: t0.toISOString(), userId: user.id }));
      made.push(await identities.create(c, { integration: integ, traderId: leaver.id, kind: 'device', value: `SEP${ext}AB`, validFrom: t0.toISOString(), userId: user.id }));
    });

    // a leaver cannot take over
    await db.query('UPDATE traders SET left_at = now(), active = false WHERE id = $1', [third.id]);
    const bad = await post(`/traders/${leaver.id}/retire`, { leftAt: leftAt.toISOString(), successorId: third.id });
    check(bad.status === 409, 'a person who has left cannot be chosen as successor', `${bad.status} ${bad.body.error}`);

    const r = await post(`/traders/${leaver.id}/retire`, { leftAt: leftAt.toISOString(), reason: 'Resigned', successorId: successor.id });
    check(r.status === 200 && r.body.handedOver === 2 && r.body.identitiesEnded === 2 && r.body.successor === 'Test successor', 'leaver recorded and both identities handed over', JSON.stringify(r.body));

    const { rows: rows } = await db.query('SELECT trader_id, kind, valid_from, valid_to FROM trader_identities WHERE integration_id = $1 AND value_norm IN ($2, $3) ORDER BY valid_from, kind',
      [integ.id, ext, `sep${ext}ab`]);
    const mine = rows.filter((x) => Number(x.trader_id) === Number(leaver.id));
    const theirs = rows.filter((x) => Number(x.trader_id) === Number(successor.id));
    check(mine.length === 2 && mine.every((x) => +new Date(x.valid_to) === +leftAt) && theirs.length === 2 && theirs.every((x) => +new Date(x.valid_from) === +leftAt && !x.valid_to),
      'the leaver\'s mappings end at the leaving date and the successor\'s start at the same moment', `${mine.length} ended, ${theirs.length} current`);

    const at = async (when) => dbm.tx((c) => identities.resolve(c, { integrationId: integ.id, identities: [{ kind: 'extension', value: ext }], at: when.toISOString() }));
    const before = await at(new Date(leftAt - 60000));
    const after = await at(new Date(Date.now()));
    const idOf = (x) => x && Number(x.trader_id || (x.trader && x.trader.id) || x.traderId);
    check(idOf(before) === Number(leaver.id) && idOf(after) === Number(successor.id), 'a call before the leaving date is the leaver\'s, a call after it the successor\'s', `${JSON.stringify(before && idOf(before))} / ${JSON.stringify(after && idOf(after))}`);

    const { rows: [s2] } = await db.query('SELECT extension FROM traders WHERE id = $1', [successor.id]);
    const { rows: [l2] } = await db.query('SELECT left_at, active, left_reason FROM traders WHERE id = $1', [leaver.id]);
    check(s2.extension === ext && l2.left_at && !l2.active && l2.left_reason === 'Resigned', 'the successor\'s profile extension is filled in; the leaver is marked as left');

    // without a successor (the old behaviour)
    await db.query('UPDATE traders SET left_at = NULL, active = true WHERE id = $1', [third.id]);
    const e3 = await dbm.tx((c) => identities.create(c, { integration: integ, traderId: third.id, kind: 'userid', value: `${tag}-u`, validFrom: t0.toISOString(), userId: user.id }));
    made.push(e3);
    const r3 = await post(`/traders/${third.id}/retire`, { leftAt: leftAt.toISOString() });
    const { rows: [e3b] } = await db.query('SELECT valid_to FROM trader_identities WHERE id = $1', [e3.id]);
    check(r3.status === 200 && r3.body.handedOver === 0 && e3b.valid_to, 'without a successor the identities simply end');
  } finally {
    const ids = [leaver.id, successor.id, third.id];
    await db.query('UPDATE recordings SET identity_id = NULL WHERE identity_id IN (SELECT id FROM trader_identities WHERE trader_id = ANY($1))', [ids]);
    await db.query('DELETE FROM trader_identities WHERE trader_id = ANY($1)', [ids]);
    await db.query('DELETE FROM traders WHERE id = ANY($1)', [ids]);
    server.close();
  }
  console.log(fails ? `\n${fails} failed` : '\nall passed');
  process.exit(fails ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(2); });
