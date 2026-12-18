#!/usr/bin/env node
'use strict';
/**
 * Search refuses an unfiltered catalogue, and live view is limited to recordings.live
 * plus the org units the user can search (and replay, to play).
 *
 *   node test/live/live-view-test.js
 *
 * Uses the console database. Everything it creates is removed afterwards; the audit rows stay.
 */
process.chdir(require('path').join(__dirname, '..', '..'));
const crypto = require('crypto');
const express = require('express');
const cookieParser = require('cookie-parser');
const dbm = require('../../server/db');
const auth = require('../../server/auth');
const settings = require('../../server/services/settings');
const { errorHandler } = require('../../server/http');

const quiet = { info() {}, warn() {}, error() {}, debug() {}, child() { return quiet; } };
let fails = 0;
const check = (ok, label, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra !== '' ? ` — ${extra}` : ''}`); if (!ok) fails++; };
const MARK = `livetest-${crypto.randomBytes(3).toString('hex')}`;

(async () => {
  const realGet = settings.get;
  settings.get = async (section) => {
    const value = await realGet(section);
    return section === 'security' ? { ...value, requireMfa: false } : value;
  };
  await dbm.open(quiet);
  const db = dbm.db();

  const app = express();
  app.use(cookieParser());
  app.use(express.json());
  app.use('/api/auth', require('../../server/routes/auth')());
  app.use('/api', auth.authenticate);
  app.use('/api/recordings', require('../../server/routes/recordings')());
  app.use('/api/live-calls', require('../../server/routes/live')());
  app.use('/api/live-view', require('../../server/routes/live-view')());
  app.use(errorHandler(quiet));
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = () => {
    let cookie = '';
    return async (method, url, body) => {
      const res = await fetch(base + url, {
        method,
        headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const set = res.headers.get('set-cookie');
      if (set) cookie = set.split(';')[0];
      const text = await res.text();
      let parsed = {};
      try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = { error: text }; }
      return { status: res.status, body: parsed };
    };
  };

  const ids = { units: [], roles: [], users: [], integrations: [], recorders: [], recordings: [], lines: [] };
  try {
    const { rows: roles } = await db.query("SELECT name, permissions FROM roles WHERE builtin AND name IN ('Administrator', 'Compliance officer', 'Supervisor', 'Auditor')");
    const perm = (name) => (roles.find((r) => r.name === name) || {}).permissions || [];
    check(perm('Administrator').includes('recordings.live') && perm('Compliance officer').includes('recordings.live') && perm('Supervisor').includes('recordings.live'),
      'permission: Administrator, Compliance officer and Supervisor can watch live view');
    check(!perm('Auditor').includes('recordings.live'), 'permission: Auditor stays search-only');

    const { rows: [root] } = await db.query('SELECT id FROM org_units WHERE parent_id IS NULL ORDER BY id LIMIT 1');
    const unit = async (name) => {
      const { rows: [u] } = await db.query("INSERT INTO org_units (parent_id, type, name) VALUES ($1, 'desk', $2) RETURNING id", [root.id, name]);
      ids.units.push(u.id);
      return u.id;
    };
    const unitA = await unit(`${MARK}-a`);
    const unitB = await unit(`${MARK}-b`);

    const role = async (name, permissions) => {
      const { rows: [r] } = await db.query('INSERT INTO roles (name, description, permissions) VALUES ($1, $2, $3) RETURNING id', [name, 'live view test', permissions]);
      ids.roles.push(r.id);
      return r.id;
    };
    const fullRole = await role(`${MARK}-full`, ['recordings.live', 'recordings.search', 'recordings.replay']);
    const searchRole = await role(`${MARK}-search`, ['recordings.search']);
    const liveRole = await role(`${MARK}-live`, ['recordings.live']);
    const noReplayRole = await role(`${MARK}-noreplay`, ['recordings.live', 'recordings.search']);

    const password = crypto.randomBytes(12).toString('base64url');
    const hash = await auth.hashPassword(password);
    const user = async (name, roleId) => {
      const { rows: [u] } = await db.query(
        'INSERT INTO users (username, display_name, password_hash, org_unit_id, must_change_password) VALUES ($1,$2,$3,$4,false) RETURNING id',
        [name, name, hash, unitA],
      );
      ids.users.push(u.id);
      await db.query('INSERT INTO user_grants (user_id, role_id, org_unit_id) VALUES ($1,$2,$3)', [u.id, roleId, unitA]);
      const b = browser();
      const login = await b('POST', '/api/auth/login', { username: name, password });
      if (login.status !== 200) throw new Error(`login ${name} failed: ${login.status} ${login.body.error || ''}`);
      return b;
    };
    const full = await user(`${MARK}-full`, fullRole);
    const searchOnly = await user(`${MARK}-search`, searchRole);
    const liveOnly = await user(`${MARK}-live`, liveRole);
    const noReplay = await user(`${MARK}-noreplay`, noReplayRole);

    const integration = async (name, orgUnitId, enabled, secret) => {
      const { rows: [i] } = await db.query(
        'INSERT INTO integrations (type, name, org_unit_id, enabled, config, secrets) VALUES ($1,$2,$3,$4,$5::jsonb,$6) RETURNING id',
        ['sip', name, orgUnitId, enabled, JSON.stringify({ password: secret }), secret],
      );
      ids.integrations.push(i.id);
      return i.id;
    };
    const integA = await integration(`${MARK}-a`, unitA, true, `${MARK}-secret`);
    const integB = await integration(`${MARK}-b`, unitB, true, `${MARK}-secret-b`);
    const integOff = await integration(`${MARK}-off`, unitA, false, `${MARK}-secret-off`);

    const recording = async (orgUnitId, integrationId, media, minutesAgo) => {
      const start = new Date(Date.now() - minutesAgo * 60 * 1000);
      const { rows: [r] } = await db.query(
        `INSERT INTO recordings (org_unit_id, integration_id, media_type, direction, local_party, remote_party, call_ref, start_time, end_time, duration_ms, status, retention_days, retention_until)
         VALUES ($1,$2,$3,'outbound','1001','2002',$4,$5,$6,60000,'archived',1825,$7) RETURNING id`,
        [orgUnitId, integrationId, media, MARK, start, new Date(start.getTime() + 60000), new Date(start.getTime() + 1825 * 86400000)],
      );
      ids.recordings.push(r.id);
      return r.id;
    };
    const { rows: [line] } = await db.query("INSERT INTO lines (org_unit_id, name, type) VALUES ($1, $2, 'dial') RETURNING id", [unitA, `${MARK}-line`]);
    ids.lines.push(line.id);
    const recent = await recording(unitA, integA, 'voice', 5);
    await db.query('UPDATE recordings SET line_id = $1, call_meta = $2::jsonb WHERE id = $3', [line.id, JSON.stringify({ source_caller_id: '02070001111', destination_caller_id: '07700900999' }), recent]);
    const thirty = await recording(unitA, integA, 'voice', 30);
    const old = await recording(unitA, integA, 'voice', 120);
    const chat = await recording(unitA, integA, 'chat', 5);
    const otherOrg = await recording(unitB, integA, 'voice', 5);

    const logger = async (name, orgUnitId, integrationId, key) => {
      const status = { liveCalls: [{ key, kind: 'siprec', startTime: new Date().toISOString(), localParty: '1001', remoteParty: '2002', streams: 1, identities: [], routers: ['10.9.9.9:5070', '10.9.9.8:5072'] }] };
      const { rows: [rec] } = await db.query(
        `INSERT INTO recorders (name, org_unit_id, integration_id, token_hash, token_hint, last_seen_at, status)
         VALUES ($1,$2,$3,$4,'test',now(),$5::jsonb) RETURNING id`,
        [name, orgUnitId, integrationId, crypto.randomBytes(8).toString('hex'), JSON.stringify(status)],
      );
      ids.recorders.push(rec.id);
      return rec.id;
    };
    const loggerA = await logger(`${MARK}-logger-a`, unitA, integA, 'seen');
    const seenCall = `${loggerA}:seen`;
    const hiddenCall = `${await logger(`${MARK}-logger-b`, unitB, integA, 'hidden')}:hidden`;
    const { rows: [router] } = await db.query(
      `INSERT INTO recorders (name, org_unit_id, role, token_hash, token_hint, last_seen_at, status)
       VALUES ($1,$2,'router',$3,'test',now(),$4::jsonb) RETURNING id`,
      [`${MARK}-router`, unitA, crypto.randomBytes(8).toString('hex'), JSON.stringify({ sipAddress: '10.9.9.9:5070' })],
    );
    ids.recorders.push(router.id);
    const { rows: [otherRouter] } = await db.query(
      `INSERT INTO recorders (name, org_unit_id, role, token_hash, token_hint, last_seen_at, status)
       VALUES ($1,$2,'router',$3,'test',now(),$4::jsonb) RETURNING id`,
      [`${MARK}-router-b`, unitA, crypto.randomBytes(8).toString('hex'), JSON.stringify({ sipAddress: '10.9.9.8:5072' })],
    );
    ids.recorders.push(otherRouter.id);
    await db.query('UPDATE recordings SET recorder_id = $1, router_hops = $2 WHERE id = $3', [loggerA, ['10.9.9.9:5070', '10.9.9.9:5070'], recent]);

    const bare = await full('GET', '/api/recordings');
    const paging = await full('GET', '/api/recordings?pageSize=50&sort=start_desc');
    const junk = await full('GET', '/api/recordings?quality=nope');
    check(bare.status === 400 && paging.status === 400 && junk.status === 400, 'search: no filter, paging alone, or an ignored flag is refused', `${bare.status}/${paging.status}/${junk.status}`);
    const found = await full('GET', `/api/recordings?callRef=${encodeURIComponent(MARK)}`);
    const foundIds = (found.body.rows || []).map((r) => r.id);
    check(found.status === 200 && [recent, thirty, old, chat].every((id) => foundIds.includes(id)) && !foundIds.includes(otherOrg),
      'search: a real filter returns only recordings in the user\'s org units', `${found.status} ${foundIds.length}`);
    const byCli = await full('GET', `/api/recordings?cli=${encodeURIComponent('020 7000 1111')}`);
    const byDialled = await full('GET', `/api/recordings?dialled=900999`);
    const byLine = await full('GET', `/api/recordings?lineName=${encodeURIComponent(`${MARK}-line`)}`);
    const byNumber = await full('GET', `/api/recordings?q=${encodeURIComponent('07700900999')}`);
    const cliRow = (byCli.body.rows || []).find((r) => r.id === recent);
    check(byCli.status === 200 && cliRow && cliRow.cli === '02070001111' && cliRow.dialled === '07700900999' && !(byCli.body.rows || []).some((r) => r.id === thirty),
      'search: CLI matches ignoring spaces, and the row carries CLI and number dialled');
    check(byDialled.status === 200 && (byDialled.body.rows || []).some((r) => r.id === recent) && !(byDialled.body.rows || []).some((r) => r.id === thirty),
      'search: number dialled matches a part of the number');
    check(byLine.status === 200 && (byLine.body.rows || []).some((r) => r.id === recent && r.line_name === `${MARK}-line`) && !(byLine.body.rows || []).some((r) => r.id === thirty),
      'search: line name contains matches the line');
    check(byNumber.status === 200 && (byNumber.body.rows || []).some((r) => r.id === recent),
      'search: the text box finds a number dialled');

    const ints = await full('GET', '/api/live-view/integrations');
    const names = (ints.body.integrations || []).map((i) => i.name);
    const leaked = JSON.stringify(ints.body).includes(`${MARK}-secret`);
    const onlySafe = (ints.body.integrations || []).every((i) => Object.keys(i).length === 3 && 'id' in i && 'name' in i && 'type' in i);
    check(ints.status === 200 && names.includes(`${MARK}-a`) && !names.includes(`${MARK}-b`) && !names.includes(`${MARK}-off`) && !leaked && onlySafe,
      'integrations: enabled sources in both live and search scope, with no config or secrets', names.join(','));

    const noInts = await liveOnly('GET', '/api/live-view/integrations');
    check(noInts.status === 200 && noInts.body.integrations.length === 0, 'integrations: live view without search sees none');
    check((await searchOnly('GET', '/api/live-view/integrations')).status === 403, 'integrations: search without live view is refused');
    check((await searchOnly('GET', '/api/live-calls')).status === 403, 'dashboard live calls: search without live view is refused');

    const calls = await full('GET', `/api/live-view/calls?integrationId=${integA}`);
    const callIds = (calls.body.calls || []).map((c) => c.id);
    const seen = (calls.body.calls || []).find((c) => c.id === seenCall);
    check(calls.status === 200 && callIds.includes(seenCall) && !callIds.includes(hiddenCall), 'calls: only this integration, and only org units the user can search', callIds.join(','));
    check(seen && seen.logger === `${MARK}-logger-a` && seen.router === `${MARK}-router, ${MARK}-router-b`, 'calls: the router that placed the call and the logger capturing it', seen && `${seen.router} / ${seen.logger}`);
    check((await full('GET', '/api/live-view/calls')).status === 400, 'calls: an integration is required');
    check((await full('GET', `/api/live-view/calls?integrationId=${integB}`)).status === 404, 'calls: an integration outside live view is not found');
    const dash = await full('GET', '/api/live-calls');
    const dashIds = (dash.body.calls || []).map((c) => c.id);
    check(dash.status === 200 && dashIds.includes(seenCall) && !dashIds.includes(hiddenCall), 'dashboard live calls: same org-unit limit');
    check((await liveOnly('GET', `/api/live-view/calls?integrationId=${integA}`)).body.calls.length === 0, 'calls: live view without search sees no calls');

    const rowsOf = async (who, since) => who('GET', `/api/live-view/recordings?integrationId=${integA}${since ? `&since=${encodeURIComponent(since)}` : ''}`);
    const def = await rowsOf(full);
    const defIds = (def.body.rows || []).map((r) => r.id);
    const recentRow = (def.body.rows || []).find((r) => r.id === recent);
    check(def.status === 200 && defIds.includes(recent) && !defIds.includes(thirty) && !defIds.includes(old) && !defIds.includes(chat) && !defIds.includes(otherOrg)
      && def.body.rows.every((r) => r.can.replay === true && r.transcript === undefined),
      'recordings: the last 15 minutes of voice in search scope, with replay allowed', defIds.join(','));
    check(recentRow && recentRow.logger_name === `${MARK}-logger-a` && recentRow.router_name === `${MARK}-router`,
      'recordings: the router and logger are named, and a repeated hop is named once', recentRow && `${recentRow.router_name} / ${recentRow.logger_name}`);
    const wider = await rowsOf(full, new Date(Date.now() - 40 * 60 * 1000).toISOString());
    const widerIds = (wider.body.rows || []).map((r) => r.id);
    check(widerIds.includes(recent) && widerIds.includes(thirty) && !widerIds.includes(old), 'recordings: a since inside the hour keeps that window');
    const clamped = await rowsOf(full, new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString());
    const clampedIds = (clamped.body.rows || []).map((r) => r.id);
    check(clampedIds.includes(thirty) && !clampedIds.includes(old), 'recordings: since cannot look back more than an hour');
    check((await liveOnly('GET', `/api/live-view/recordings?integrationId=${integA}`)).body.rows.length === 0, 'recordings: live view without search sees none');

    const hiddenPlay = await noReplay('GET', `/api/live-view/recordings?integrationId=${integA}`);
    const hiddenRow = (hiddenPlay.body.rows || []).find((r) => r.id === recent);
    const replay = await noReplay('POST', `/api/recordings/${recent}/replay`, {});
    check(!!hiddenRow && hiddenRow.can.replay === false && replay.status === 403, 'replay: listed, but playback is refused without recordings.replay', `${replay.status}`);

    const watched = await full('POST', '/api/live-view/watch', { integrationId: integA });
    await full('GET', `/api/live-view/calls?integrationId=${integA}`);
    await full('GET', `/api/live-view/recordings?integrationId=${integA}`);
    const { rows: [auditRow] } = await db.query(
      "SELECT COUNT(*)::int AS n FROM audit_log WHERE action = 'live.watch' AND username = $1 AND target_id = $2",
      [`${MARK}-full`, String(integA)],
    );
    check(watched.status === 200 && auditRow.n === 1, 'audit: choosing an integration is recorded once, polls are not', auditRow.n);
  } finally {
    if (ids.recordings.length) await db.query('DELETE FROM recordings WHERE id = ANY($1::bigint[])', [ids.recordings]);
    if (ids.lines.length) await db.query('DELETE FROM lines WHERE id = ANY($1::bigint[])', [ids.lines]);
    if (ids.recorders.length) await db.query('DELETE FROM recorders WHERE id = ANY($1::bigint[])', [ids.recorders]);
    if (ids.integrations.length) await db.query('DELETE FROM integrations WHERE id = ANY($1::bigint[])', [ids.integrations]);
    if (ids.users.length) await db.query('DELETE FROM user_grants WHERE user_id = ANY($1::bigint[])', [ids.users]);
    if (ids.users.length) await db.query('DELETE FROM users WHERE id = ANY($1::bigint[])', [ids.users]);
    if (ids.roles.length) await db.query('DELETE FROM roles WHERE id = ANY($1::bigint[])', [ids.roles]);
    if (ids.units.length) await db.query('DELETE FROM org_units WHERE id = ANY($1::bigint[])', [ids.units]);
    settings.get = realGet;
    server.close();
    await dbm.close();
  }
  console.log(fails ? `\n${fails} FAILED` : '\nall passed');
  process.exit(fails ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(1); });
