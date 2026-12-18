#!/usr/bin/env node
'use strict';
/**
 * Retiring and deleting integrations, through the integrations API (in process, against the console database; test
 * rows are removed afterwards):
 *   - an integration that never recorded anything can be deleted (with its name typed to confirm)
 *   - one with recordings cannot be deleted: it is retired. Retiring needs a reason and the name; it disables the
 *     integration and its servers, takes it out of its recording group, ends its current identity mappings (history
 *     kept) and unassigns WBA feeds — and leaves its recordings exactly as they were (archived, same retention)
 *   - a retired integration cannot be switched back on until reinstated; reinstating leaves it disabled
 *
 *   node test/metadata/integration-retire-test.js
 */
process.chdir(require('path').join(__dirname, '..', '..'));
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const dbm = require('../../server/db');
const access = require('../../server/services/access');
const ingest = require('../../server/services/ingest');
const store = require('../../server/services/archive-store');
const wav = require('../../server/services/wav');
const { errorHandler } = require('../../server/http');

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
let fails = 0;
const check = (ok, label, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra !== '' ? ` — ${extra}` : ''}`); if (!ok) fails++; };
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'siprec-retire-'));

(async () => {
  await dbm.open(quiet);
  const db = dbm.db();
  const { rows: [user] } = await db.query("SELECT * FROM users WHERE username = 'smoketest'");
  const { rows: [root] } = await db.query('SELECT id FROM org_units WHERE parent_id IS NULL ORDER BY id LIMIT 1');
  const { rows: [group] } = await db.query('SELECT id, name FROM recording_groups ORDER BY id LIMIT 1');
  const { rows: [trader] } = await db.query('SELECT id FROM traders ORDER BY id LIMIT 1');
  const app = express();
  app.use(express.json());
  app.use(async (req, res, next) => { req.user = user; req.access = await access.load(user.id); next(); });
  app.use('/api/integrations', require('../../server/routes/integrations')().integrations);
  app.use(errorHandler(quiet));
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api/integrations`;
  const call = async (method, url, body) => {
    const res = await fetch(`${base}${url}`, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  const made = { integrations: [], recs: [] };
  const n = Date.now().toString(36);
  try {
    const create = async (name) => {
      const r = await call('POST', '/', { type: 'bt_siprec', name, orgUnitId: root.id, enabled: true, config: {}, secrets: {} });
      if (r.status !== 201 && r.status !== 200) throw new Error(`create failed: ${r.status} ${JSON.stringify(r.body)}`);
      const id = r.body.id || r.body.integration?.id;
      made.integrations.push(id);
      return id;
    };

    // 1. never used: deletable
    const unused = await create(`ZZ retire test unused ${n}`);
    let r = await call('GET', `/${unused}/retire-impact`);
    check(r.status === 200 && r.body.deletable === true && r.body.recordings === 0, 'an unused integration can be deleted', JSON.stringify(r.body));
    r = await call('DELETE', `/${unused}`, {});
    check(r.status === 400, 'delete needs the name typed to confirm', `${r.status}`);
    r = await call('DELETE', `/${unused}`, { confirmName: `ZZ retire test unused ${n}` });
    const { rows: gone } = await db.query('SELECT 1 FROM integrations WHERE id = $1', [unused]);
    check(r.status === 200 && !gone.length, 'deleted', `${r.status}`);

    // 2. with a recording: retire, not delete
    const name = `ZZ retire test BT ${n}`;
    const used = await create(name);
    await call('POST', `/${used}/endpoints`, { name: 'turrets', address: '10.99.0.0/24' });
    if (group) await db.query('INSERT INTO recording_group_sources (group_id, integration_id) VALUES ($1, $2)', [group.id, used]);
    if (trader) await db.query("INSERT INTO trader_identities (trader_id, integration_id, kind, value, value_norm, valid_from) VALUES ($1, $2, 'login', $3, $3, now() - interval '1 day')", [trader.id, used, `zz-${n}`]);
    const tone = path.join(TMP, 'tone.wav');
    const data = Buffer.alloc(8000 * 2);
    fs.writeFileSync(tone, Buffer.concat([wav.header(data.length, 8000, 1), data]));
    const rec = await ingest.ingest({ startTime: new Date(Date.now() - 600000).toISOString(), streams: [{ path: tone, label: '1', role: 'local' }], integrationId: used, direction: 'inbound' });
    made.recs.push(rec.id);
    const { rows: [before] } = await db.query('SELECT status, retention_until, integration_id FROM recordings WHERE id = $1', [rec.id]);

    r = await call('GET', `/${used}/retire-impact`);
    check(r.body.deletable === false && r.body.recordings === 1 && r.body.keptUntil && r.body.servers === 1 && (!group || r.body.groups.includes(group.name)) && (!trader || r.body.mappings === 1),
      'impact: one recording kept until its retention date, one server, its group and mapping listed', JSON.stringify({ k: r.body.keptUntil, g: r.body.groups, m: r.body.mappings }));
    r = await call('DELETE', `/${used}`, { confirmName: name });
    check(r.status === 409 && /retire it/i.test(r.body.error || ''), 'delete refused: it has recordings — retire it instead', r.body.error);
    r = await call('POST', `/${used}/retire`, { confirmName: name });
    check(r.status === 400, 'retiring needs a reason', `${r.status}`);
    r = await call('POST', `/${used}/retire`, { reason: 'turrets replaced (test)', confirmName: name });
    check(r.status === 200, 'retired', `${r.status} ${r.body.error || ''}`);

    const { rows: [i] } = await db.query('SELECT enabled, retired_at, retired_reason FROM integrations WHERE id = $1', [used]);
    const { rows: [eps] } = await db.query('SELECT COUNT(*) FILTER (WHERE enabled)::int AS on FROM integration_endpoints WHERE integration_id = $1', [used]);
    const { rows: [src] } = await db.query('SELECT COUNT(*)::int AS n FROM recording_group_sources WHERE integration_id = $1', [used]);
    const { rows: [ids] } = await db.query('SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE valid_to IS NULL)::int AS current FROM trader_identities WHERE integration_id = $1', [used]);
    check(!i.enabled && i.retired_at && i.retired_reason === 'turrets replaced (test)', 'retired: disabled, with when and why');
    check(eps.on === 0 && src.n === 0, 'retired: its servers are disabled and it has left its recording group (routers refuse its sources)');
    check(!trader || (ids.total === 1 && ids.current === 0), 'retired: its identity mapping ended, its history kept', JSON.stringify(ids));
    const { rows: [after] } = await db.query('SELECT status, retention_until, integration_id FROM recordings WHERE id = $1', [rec.id]);
    check(after.status === 'archived' && String(after.retention_until) === String(before.retention_until) && Number(after.integration_id) === Number(used),
      'its recording is untouched: archived, same retention, still filed under the integration');
    const { rows: [a] } = await db.query("SELECT details FROM audit_log WHERE action = 'integration.retired' AND target_id = $1 ORDER BY id DESC LIMIT 1", [String(used)]);
    check(a && a.details.recordingsKept === 1 && a.details.reason === 'turrets replaced (test)', 'the audit log records the retirement, what was kept and why');

    r = await call('PATCH', `/${used}`, { enabled: true });
    check(r.status === 409, 'a retired integration cannot be switched on', `${r.status}`);
    r = await call('POST', `/${used}/endpoints`, { name: 'more', address: '10.98.0.1' });
    check(r.status === 409, 'a retired integration takes no new servers', `${r.status}`);
    r = await call('POST', `/${used}/reinstate`, {});
    const { rows: [back] } = await db.query('SELECT enabled, retired_at FROM integrations WHERE id = $1', [used]);
    check(r.status === 200 && !back.retired_at && !back.enabled, 'reinstated: no longer retired, still disabled until switched on');
  } catch (err) {
    check(false, 'test ran', err.message);
  } finally {
    for (const id of made.recs) {
      const { rows: [r] } = await db.query('SELECT archive_key FROM recordings WHERE id = $1', [id]);
      for (const t of ['recording_streams', 'recording_participants', 'transcript_segments', 'ingest_sessions', 'legal_hold_items']) await db.query(`DELETE FROM ${t} WHERE recording_id = $1`, [id]);
      await db.query('DELETE FROM recordings WHERE id = $1', [id]);
      if (r) await store.removeTree(r.archive_key).catch(() => {});
    }
    for (const id of made.integrations) {
      await db.query('DELETE FROM trader_identities WHERE integration_id = $1', [id]);
      await db.query('DELETE FROM recording_group_sources WHERE integration_id = $1', [id]);
      await db.query('DELETE FROM integrations WHERE id = $1', [id]);
    }
    server.close();
    fs.rmSync(TMP, { recursive: true, force: true });
  }
  console.log(fails ? `\n${fails} failed` : '\nall passed');
  process.exit(fails ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(2); });
