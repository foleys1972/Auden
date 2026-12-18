#!/usr/bin/env node
'use strict';
/**
 * Router allocation: shared and dedicated routers (in process, against the console database; test rows are removed
 * afterwards):
 *   - a router with no integrations is shared: its placement view holds every integration's source addresses
 *   - a router given integrations is dedicated: its placement view holds only theirs
 *   - an integration uses its own routers once one has connected; shared routers still accept its calls
 *   - the integration page lists the routers it uses, adds existing routers, and asks before a router left with no
 *     integration joins the shared routers; an integration can join a router that serves another
 *   - draining the only router an integration has is flagged as stopping its recording
 *
 *   node test/metadata/router-allocation-test.js
 */
process.chdir(require('path').join(__dirname, '..', '..'));
const express = require('express');
const dbm = require('../../server/db');
const access = require('../../server/services/access');
const topology = require('../../server/services/topology');
const { errorHandler } = require('../../server/http');

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
let fails = 0;
const check = (ok, label, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra !== '' ? ` — ${extra}` : ''}`); if (!ok) fails++; };

(async () => {
  await dbm.open(quiet);
  const db = dbm.db();
  const { rows: [user] } = await db.query("SELECT * FROM users WHERE username = 'smoketest'");
  const { rows: [root] } = await db.query('SELECT id FROM org_units WHERE parent_id IS NULL ORDER BY id LIMIT 1');
  const { rows: [group] } = await db.query('SELECT id, name FROM recording_groups ORDER BY id LIMIT 1');
  if (!group) throw new Error('needs a recording group in the console database');
  const app = express();
  app.use(express.json());
  app.use(async (req, res, next) => { req.user = user; req.access = await access.load(user.id); next(); });
  app.use('/api/integrations', require('../../server/routes/integrations')().integrations);
  app.use('/api/recorders', require('../../server/routes/recorders')());
  app.use(errorHandler(quiet));
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const call = async (method, url, body) => {
    const res = await fetch(`${base}${url}`, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  const made = { integrations: [], recorders: [] };
  const n = Date.now().toString(36);
  // TEST-NET-1 addresses: never a real source
  const ADDR = { x: '192.0.2.201', y: '192.0.2.202' };
  try {
    const integration = async (key) => {
      const r = await call('POST', '/integrations', { type: 'bt_siprec', name: `alloc-${key}-${n}`, orgUnitId: root.id, enabled: true, config: {}, secrets: {},
        endpoints: [{ name: `sbc-${key}`, address: ADDR[key] }] });
      if (r.status !== 201) throw new Error(`create integration: ${r.status} ${JSON.stringify(r.body)}`);
      made.integrations.push(r.body.id);
      await db.query('INSERT INTO recording_group_sources (group_id, integration_id) VALUES ($1,$2)', [group.id, r.body.id]);
      return r.body.id;
    };
    const router = async (name, integrationIds) => {
      const r = await call('POST', '/recorders', { role: 'router', name: `${name}-${n}`, orgUnitId: root.id, integrationIds });
      if (r.status !== 201) throw new Error(`register router: ${r.status} ${JSON.stringify(r.body)}`);
      made.recorders.push(r.body.id);
      return r.body.id;
    };
    const sees = async (routerId) => (await topology.placementView(quiet, routerId)).sources.map((s) => s.match);

    const X = await integration('x');
    const Y = await integration('y');
    const shared = await router('alloc-shared');
    const dedX = await router('alloc-ded-x', [X]);

    // 1. shared and dedicated placement views
    let v = await sees(shared);
    check(v.includes(ADDR.x) && v.includes(ADDR.y), 'shared router takes calls from every integration', v.filter((a) => a.startsWith('192.0.2.')).join(', '));
    v = await sees(dedX);
    check(v.includes(ADDR.x) && !v.includes(ADDR.y), 'dedicated router takes calls only from its integration', v.join(', '));

    // 2. the router list shows the allocation
    const list = (await call('GET', '/recorders')).body.recorders;
    check((list.find((r) => r.id === dedX).router_integrations || []).map((i) => i.id).join() === String(X), 'recorders list shows the dedicated router’s integration');
    check((list.find((r) => r.id === shared).router_integrations || []).length === 0, 'recorders list shows the shared router with none');

    // 3. its own router is not installed yet: the integration still uses the shared routers, and lists both
    let detail = (await call('GET', `/integrations/${X}`)).body;
    const pend = detail.routers.find((x) => x.id === dedX);
    check(pend && pend.pending && detail.routers.some((x) => x.id === shared), 'own router not installed yet: listed as pending, with the shared routers', detail.routers.map((x) => `${x.name}${x.pending ? ' (pending)' : ''}`).join(', '));
    // once it has connected, the integration uses only its own routers (the shared one still accepts its calls)
    await db.query("UPDATE recorders SET last_seen_at = now(), mode = 'active', enabled = true WHERE id = ANY($1::bigint[])", [[dedX, shared]]);
    detail = (await call('GET', `/integrations/${X}`)).body;
    check(detail.routers.map((x) => x.id).join() === String(dedX), 'once its router has connected, the integration lists only its own router', detail.routers.map((x) => x.name).join(', '));
    v = await sees(shared);
    check(v.includes(ADDR.x), 'the shared router still accepts its calls (moving it never drops a call)');
    detail = (await call('GET', `/integrations/${Y}`)).body;
    check(detail.routers.some((x) => x.id === shared) && !detail.routers.some((x) => x.id === dedX), 'the other integration lists the shared router, not X’s router');

    // 4. draining the only router an integration uses is flagged, even with another router up
    let imp = await topology.impact(dedX, 'draining');
    check(imp.blocking && /alloc-x-/.test(imp.warnings.join(' ')), 'draining the only router of an integration is flagged, with another router up', imp.warnings.join(' '));
    imp = await topology.impact(shared, 'draining');
    // other shared routers in service (the lab's own) still cover Y; X is never at risk from the shared router
    const { rows: [o] } = await db.query("SELECT COUNT(*)::int AS n FROM recorders r WHERE r.role = 'router' AND r.enabled AND r.mode = 'active' AND r.last_seen_at > now() - interval '20 seconds' AND r.id <> ALL($1::bigint[]) AND NOT EXISTS (SELECT 1 FROM router_integrations x WHERE x.router_id = r.id)", [[dedX, shared]]);
    check(!/alloc-x-/.test(imp.warnings.join(' ')) && (o.n > 0 ? !imp.blocking : /alloc-y-/.test(imp.warnings.join(' '))), `draining the shared router flags only integrations that would have no router (${o.n} other shared router(s) up)`, imp.warnings.join(' '));

    // 5. from the integration page: add an existing (shared) router to Y, then take it away again
    let r = await call('PUT', `/integrations/${Y}/routers`, { routerIds: [shared] });
    check(r.status === 200 && r.body.routers.some((x) => x.id === shared && x.dedicated), 'existing router added to an integration from its page', r.status);
    v = await sees(shared);
    check(v.includes(ADDR.y) && !v.includes(ADDR.x), 'that router now serves only that integration', v.filter((a) => a.startsWith('192.0.2.')).join(', '));
    r = await call('PUT', `/integrations/${Y}/routers`, { routerIds: [] });
    check(r.status === 409 && r.body.needsConfirm, 'taking a router’s last integration away asks first (it joins the shared routers)', `${r.status} ${r.body.error || ''}`);
    r = await call('PUT', `/integrations/${Y}/routers`, { routerIds: [], confirmShared: true });
    v = await sees(shared);
    check(r.status === 200 && v.includes(ADDR.x) && v.includes(ADDR.y), 'confirmed: it is shared again and the integration uses the shared routers', v.filter((a) => a.startsWith('192.0.2.')).join(', '));

    // 6. one router serving two integrations (Y joins X's router)
    r = await call('PUT', `/integrations/${Y}/routers`, { routerIds: [dedX] });
    v = await sees(dedX);
    check(r.status === 200 && v.includes(ADDR.x) && v.includes(ADDR.y), 'an integration joins a router that already serves another', v.join(', '));
    detail = (await call('GET', `/integrations/${Y}`)).body;
    check(detail.routers.length === 1 && detail.routers[0].alsoServes.some((x) => x.id === X), 'its page shows the router also serves the other integration');
    await db.query('UPDATE recorders SET last_seen_at = NULL WHERE id = ANY($1::bigint[])', [[dedX, shared]]);

    // 7. only recording sources that come through a router can be allocated
    const { rows: [wba] } = await db.query("INSERT INTO integrations (type, name, org_unit_id, enabled, pool_mode, config) VALUES ('bt_wba', $1, $2, false, 'none', '{}') RETURNING id", [`alloc-wba-${n}`, root.id]);
    made.integrations.push(wba.id);
    r = await call('PATCH', `/recorders/${dedX}`, { integrationIds: [wba.id] });
    check(r.status === 400, 'a metadata-only integration cannot be allocated a router', `${r.status} ${r.body.error || ''}`);
  } catch (err) {
    check(false, 'test ran', err.stack);
  } finally {
    await db.query('DELETE FROM recorders WHERE id = ANY($1::bigint[])', [made.recorders]);
    await db.query('DELETE FROM integration_endpoints WHERE integration_id = ANY($1::bigint[])', [made.integrations]);
    await db.query('DELETE FROM recording_group_sources WHERE integration_id = ANY($1::bigint[])', [made.integrations]);
    await db.query('DELETE FROM integrations WHERE id = ANY($1::bigint[])', [made.integrations]);
    server.close();
    await dbm.close?.();
    console.log(fails ? `\n${fails} FAILED` : '\nall passed');
    process.exit(fails ? 1 : 0);
  }
})();
