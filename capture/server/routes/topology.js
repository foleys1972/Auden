'use strict';
/**
 * Topology & maintenance (spec Part 9): recording groups, the overall topology view,
 * maintenance mode for integration servers (their SBCs / CUCM nodes / WBA servers), and maintenance windows.
 */
const express = require('express');
const { db, tx } = require('../db');
const { need } = require('../auth');
const audit = require('../services/audit');
const topology = require('../services/topology');
const { wrap, HttpError, actor, id, str } = require('../http');
const types = require('../services/integration-types');

const PERM = 'integrations.manage';

/** PBXs, CUCM nodes and turrets are taken out of service on that system, not from this console. */
function maintainedElsewhere(type) {
  if (type === 'cisco_cucm') return 'A CUCM subscriber is put in maintenance by the Cisco team on CUCM, not from this console';
  if (type === 'bt_siprec' || type === 'bt_vrcommand') return 'A turret or TPO is put in maintenance on the BT system, not from this console';
  return 'A PBX or SBC is put in maintenance on that system, not from this console';
}

module.exports = function topologyRoutes() {
  const r = express.Router();
  // NB: mounted at /api, so the permission is checked per route — a router-level r.use() would apply to every /api request

  r.get('/topology', need(PERM), wrap(async (req, res) => {
    const { groups, sources, nodes } = await topology.loadAll();
    const { pendingSources } = await topology.placementView();
    const { rows: eps } = await db().query(
      `SELECT e.id, e.integration_id, e.name, e.address, e.priority, e.enabled, e.status, e.status_detail, e.mode, e.mode_reason, e.mode_set_at,
              i.name AS integration_name, i.type AS integration_type
       FROM integration_endpoints e JOIN integrations i ON i.id = e.integration_id ORDER BY i.name, e.priority, e.name`,
    );
    const { rows: windows } = await db().query(
      `SELECT w.*, u.username AS created_by_name FROM maintenance_windows w LEFT JOIN users u ON u.id = w.created_by
       WHERE w.status IN ('scheduled', 'active') OR w.ends_at > now() - interval '7 days' ORDER BY w.starts_at`,
    );
    const { rows: ints } = await db().query('SELECT id, name, type FROM integrations WHERE type = ANY($1::text[]) AND retired_at IS NULL ORDER BY name', [types.RECORDING_TYPES]);
    // what each import server pulls, with the health its last report gave
    const { rows: imps } = await db().query(
      'SELECT id, name, type, enabled, status, status_detail, last_seen_at, importer_id FROM integrations WHERE importer_id IS NOT NULL ORDER BY name',
    );
    const importsBy = new Map();
    for (const i of imps) {
      const k = String(i.importer_id);
      if (!importsBy.has(k)) importsBy.set(k, []);
      importsBy.get(k).push({ id: i.id, name: i.name, type: i.type, enabled: i.enabled, status: i.status, detail: i.status_detail, lastSeenAt: i.last_seen_at });
    }
    const node = (n) => ({
      ...n,
      restartStatus: n.restart_status || null,
      online: topology.isOnline(n),
      activeCalls: Number((n.status || {}).activeCalls) || 0,
      spoolSessions: Number((n.status || {}).spoolSessions) || 0,
      eligible: topology.eligible(n),
      ...(n.role === 'logger' ? { callLimit: topology.limit(n), limitSource: topology.limitSource(n) } : {}),
    });
    // routers are the way in: with routers registered and none in service, no group is recording, whatever its loggers say
    const routersOn = nodes.filter((n) => n.role === 'router' && n.enabled);
    const probe = require('../services/sip-probe');
    const routerUp = (n) => n.mode === 'active' && (topology.isOnline(n) || probe.answering(n.id)) && !probe.failing(n.id);
    const noRouter = routersOn.length > 0 && !routersOn.some(routerUp);
    // router allocation: shared routers take every integration, dedicated ones only those assigned to them
    const alloc = await topology.routerAllocation(nodes.filter((n) => n.role === 'router'));
    const routersOf = (integrationId) => routersOn.filter((n) => alloc.usesRouter(n.id, integrationId));
    const withRouters = (s) => {
      if (!types.viaRouter(s.type) && s.type !== 'bt_vrcommand') return { ...s, routers: null };
      const rs = routersOf(s.integration_id);
      return { ...s, routers: rs.map((n) => ({ id: n.id, name: n.name, inService: routerUp(n) })), noRouter: !rs.some(routerUp) };
    };
    const intName = new Map([...sources.map((s) => [Number(s.integration_id), s.name]), ...ints.map((i) => [Number(i.id), i.name])]);
    res.json({
      noRouter,
      pendingSources,
      groups: groups.map((g) => {
        const loggers = nodes.filter((n) => n.group_id === g.id && n.role === 'logger').map(node);
        const inService = loggers.filter((l) => l.eligible).length;
        const gs = sources.filter((s) => s.group_id === g.id).map(withRouters);
        const fed = gs.filter((s) => s.routers);
        return {
          ...g,
          sources: gs,
          loggers,
          inService,
          // calls the pool can take right now: the sum of the limits of the loggers taking new calls
          capacity: loggers.filter((l) => l.eligible || (l.mode === 'active' && l.online)).reduce((s, l) => s + l.callLimit, 0),
          // SIPREC, Cisco and IPTrade all come in through a router, so no router in service means the group is down
          // a source with no router in service that takes its calls is not being recorded
          health: inService === 0 || (fed.length && fed.every((s) => s.noRouter)) ? 'down'
            : inService < g.min_active_loggers || (g.redundancy === '2n' && inService < 2) || fed.some((s) => s.noRouter) || pendingSources.some((s) => s.groupId === g.id) ? 'reduced' : 'ok',
        };
      }),
      routers: nodes.filter((n) => n.role === 'router').map((n) => {
        const own = alloc.assigned.get(Number(n.id)) || [];
        return { ...node(n), allocation: own.length ? 'dedicated' : 'shared', integrations: own.map((iid) => ({ id: iid, name: intName.get(iid) || null })) };
      }),
      importers: nodes.filter((n) => n.role === 'importer').map((n) => ({ ...node(n), imports: importsBy.get(String(n.id)) || [] })),
      oversight: nodes.filter((n) => n.role === 'oversight' || n.role === 'transcriber' || n.role === 'reviewer').map(node),
      colocation: topology.colocation(nodes),
      portWarnings: topology.portWarnings(nodes),
      ungroupedLoggers: nodes.filter((n) => n.role === 'logger' && !n.group_id).map(node),
      servers: eps,
      windows,
      sourceIntegrations: ints,
    });
  }));

  // ------------------------------------------------------------ recording groups
  const readGroup = async (b, partial) => {
    const out = {};
    if (!partial || 'name' in b) out.name = str(b.name, 'name', { required: true, max: 100 });
    if (!partial || 'orgUnitId' in b) out.org_unit_id = id(b.orgUnitId, 'orgUnitId');
    if (!partial || 'redundancy' in b) {
      if (!['n_plus_1', '2n'].includes(b.redundancy || 'n_plus_1')) throw new HttpError(400, 'redundancy must be n_plus_1 or 2n');
      out.redundancy = b.redundancy || 'n_plus_1';
    }
    if (!partial || 'minActiveLoggers' in b) {
      const m = b.minActiveLoggers === undefined ? 1 : Number(b.minActiveLoggers);
      if (!Number.isInteger(m) || m < 0 || m > 100) throw new HttpError(400, 'minActiveLoggers must be 0-100');
      out.min_active_loggers = m;
    }
    if (!partial || 'maxCallsPerLogger' in b) {
      const v = b.maxCallsPerLogger;
      if (v === null || v === undefined || v === '' || v === 0) out.max_calls_per_logger = null;
      else {
        const m = Number(v);
        if (!Number.isInteger(m) || m < 1 || m > 10000) throw new HttpError(400, 'maxCallsPerLogger must be 1-10000, or empty for no pool limit');
        out.max_calls_per_logger = m;
      }
    }
    return out;
  };

  const setSources = async (c, groupId, integrationIds) => {
    const ids = [...new Set((integrationIds || []).map(Number).filter(Number.isInteger))];
    const { rows: ints } = await c.query('SELECT id, type, name, retired_at FROM integrations WHERE id = ANY($1::bigint[])', [ids]);
    const retired = ints.filter((i) => i.retired_at);
    if (retired.length) throw new HttpError(400, `${retired.map((i) => i.name).join(', ')} ${retired.length === 1 ? 'is' : 'are'} retired and cannot record`);
    if (ints.length !== ids.length) throw new HttpError(400, 'Unknown integration in sources');
    const bad = ints.filter((i) => !types.isRecordingSource(i.type));
    if (bad.length) throw new HttpError(400, `${bad.map((i) => i.name).join(', ')} cannot send recordings (only SIPREC, Cisco and the IPTrade recorder API)`);
    const { rows: taken } = await c.query(
      'SELECT i.name, g.name AS grp FROM recording_group_sources s JOIN integrations i ON i.id = s.integration_id JOIN recording_groups g ON g.id = s.group_id WHERE s.integration_id = ANY($1::bigint[]) AND s.group_id <> $2',
      [ids, groupId],
    );
    if (taken.length) throw new HttpError(409, `${taken.map((t) => `${t.name} is already in ${t.grp}`).join('; ')}`);
    await c.query('DELETE FROM recording_group_sources WHERE group_id = $1 AND NOT (integration_id = ANY($2::bigint[]))', [groupId, ids]);
    for (const i of ids) await c.query('INSERT INTO recording_group_sources (group_id, integration_id) VALUES ($1,$2) ON CONFLICT (group_id, integration_id) DO NOTHING', [groupId, i]);
    return ints;
  };

  r.post('/recording-groups', need(PERM), wrap(async (req, res) => {
    const g = await readGroup(req.body || {}, false);
    if (!req.access.can(PERM, g.org_unit_id)) throw new HttpError(403, 'You cannot manage that site');
    const out = await tx(async (c) => {
      const { rows: [row] } = await c.query(
        'INSERT INTO recording_groups (name, org_unit_id, redundancy, min_active_loggers, max_calls_per_logger) VALUES ($1,$2,$3,$4,$5) RETURNING id',
        [g.name, g.org_unit_id, g.redundancy, g.min_active_loggers, g.max_calls_per_logger],
      );
      const ints = await setSources(c, row.id, req.body.integrationIds);
      await audit.record({ ...actor(req), action: 'topology.group-created', targetType: 'recording_group', targetId: row.id, details: { ...g, sources: ints.map((i) => i.name) } }, c);
      return row;
    });
    res.status(201).json(out);
  }));

  r.patch('/recording-groups/:id', need(PERM), wrap(async (req, res) => {
    const gid = id(req.params.id);
    const { rows: [before] } = await db().query('SELECT * FROM recording_groups WHERE id = $1', [gid]);
    if (!before) throw new HttpError(404, 'Group not found');
    const g = await readGroup(req.body || {}, true);
    if (g.redundancy === '2n') {
      const { rows: once } = await db().query(
        "SELECT i.name, i.type FROM recording_group_sources s JOIN integrations i ON i.id = s.integration_id WHERE s.group_id = $1 AND i.type IN ('cisco_cucm', 'bt_vrcommand')", [gid],
      );
      const bib = once.filter((x) => x.type === 'cisco_cucm');
      const vrc = once.filter((x) => x.type === 'bt_vrcommand');
      if (bib.length) throw new HttpError(400, `2N is not possible for Cisco Built-in-Bridge sources (${bib.map((x) => x.name).join(', ')}): CUCM sends one recording copy per call`);
      if (vrc.length) throw new HttpError(400, `2N is not possible for the IPTrade recorder API (${vrc.map((x) => x.name).join(', ')}): the turret sends the audio to one logger, and the other is only a backup`);
    }
    await tx(async (c) => {
      const keys = Object.keys(g);
      if (keys.length) {
        await c.query(`UPDATE recording_groups SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')}, updated_at = now() WHERE id = $1`, [gid, ...keys.map((k) => g[k])]);
      }
      let srcNames;
      if ('integrationIds' in (req.body || {})) srcNames = (await setSources(c, gid, req.body.integrationIds)).map((i) => i.name);
      const changed = Object.fromEntries(keys.filter((k) => before[k] !== g[k]).map((k) => [k, { from: before[k], to: g[k] }]));
      if (srcNames) changed.sources = srcNames;
      await audit.record({ ...actor(req), action: 'topology.group-updated', targetType: 'recording_group', targetId: gid, details: changed }, c);
    });
    res.json({ ok: true });
  }));

  r.delete('/recording-groups/:id', need(PERM), wrap(async (req, res) => {
    const gid = id(req.params.id);
    const { rows: [n] } = await db().query('SELECT COUNT(*)::int AS n FROM recorders WHERE group_id = $1', [gid]);
    if (n.n) throw new HttpError(409, 'Move its loggers to another group first');
    const { rows: [g] } = await db().query('DELETE FROM recording_groups WHERE id = $1 RETURNING name', [gid]);
    if (!g) throw new HttpError(404, 'Group not found');
    await audit.record({ ...actor(req), action: 'topology.group-deleted', targetType: 'recording_group', targetId: gid, details: g });
    res.json({ ok: true });
  }));

  // ------------------------------------------------------------ their servers (SBC / CUCM / WBA) maintenance
  r.post('/integration-servers/:eid/mode', need(PERM), wrap(async (req, res) => {
    const eid = id(req.params.eid);
    const mode = req.body.mode;
    if (!['active', 'maintenance'].includes(mode)) throw new HttpError(400, 'mode must be "maintenance" or "active"');
    const reason = str(req.body.reason, 'reason', { required: mode === 'maintenance', max: 500 });
    const { rows: [e] } = await db().query(
      'SELECT e.*, i.org_unit_id, i.name AS integration_name, i.type AS integration_type FROM integration_endpoints e JOIN integrations i ON i.id = e.integration_id WHERE e.id = $1', [eid],
    );
    if (!e || !req.access.can(PERM, e.org_unit_id)) throw new HttpError(404, 'Server not found');
    if (types.isRecordingSource(e.integration_type)) throw new HttpError(400, maintainedElsewhere(e.integration_type));
    const { rows: [{ others }] } = await db().query(
      "SELECT COUNT(*)::int AS others FROM integration_endpoints WHERE integration_id = $1 AND id <> $2 AND enabled AND mode = 'active'", [e.integration_id, eid],
    );
    await db().query('UPDATE integration_endpoints SET mode = $2, mode_reason = $3, mode_set_by = $4, mode_set_at = now(), updated_at = now() WHERE id = $1',
      [eid, mode, mode === 'maintenance' ? reason : null, req.user.id]);
    await audit.record({ ...actor(req), action: 'topology.server-mode', targetType: 'integration', targetId: e.integration_id,
      details: { server: e.name, address: e.address, from: e.mode, to: mode, reason } });
    res.json({ ok: true, warning: mode === 'maintenance' && others === 0 ? `${e.integration_name} has no other server in service.` : null });
  }));

  // ------------------------------------------------------------ maintenance windows
  r.post('/maintenance-windows', need(PERM), wrap(async (req, res) => {
    const b = req.body || {};
    if (!['recorder', 'endpoint'].includes(b.targetType)) throw new HttpError(400, 'targetType must be recorder or endpoint');
    const targetId = id(b.targetId, 'targetId');
    const starts = new Date(b.startsAt);
    const ends = new Date(b.endsAt);
    if (Number.isNaN(starts.getTime()) || Number.isNaN(ends.getTime()) || ends <= starts) throw new HttpError(400, 'startsAt and endsAt must be dates, end after start');
    const reason = str(b.reason, 'reason', { required: true, max: 500 });
    if (b.targetType === 'endpoint') {
      const { rows: [ep] } = await db().query('SELECT i.type FROM integration_endpoints e JOIN integrations i ON i.id = e.integration_id WHERE e.id = $1', [targetId]);
      if (!ep) throw new HttpError(404, 'Target not found');
      if (types.isRecordingSource(ep.type)) throw new HttpError(400, maintainedElsewhere(ep.type));
    } else {
      const { rows: [t] } = await db().query('SELECT id FROM recorders WHERE id = $1', [targetId]);
      if (!t) throw new HttpError(404, 'Target not found');
    }
    const { rows: [w] } = await db().query(
      'INSERT INTO maintenance_windows (target_type, target_id, starts_at, ends_at, reason, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
      [b.targetType, targetId, starts.toISOString(), ends.toISOString(), reason, req.user.id],
    );
    await audit.record({ ...actor(req), action: 'topology.window-scheduled', targetType: b.targetType, targetId,
      details: { windowId: w.id, startsAt: starts.toISOString(), endsAt: ends.toISOString(), reason } });
    res.status(201).json(w);
  }));

  r.delete('/maintenance-windows/:wid', need(PERM), wrap(async (req, res) => {
    const { rows: [w] } = await db().query(
      "UPDATE maintenance_windows SET status = 'cancelled' WHERE id = $1 AND status = 'scheduled' RETURNING *", [id(req.params.wid)],
    );
    if (!w) throw new HttpError(409, 'Only scheduled (not yet started) windows can be cancelled — return the server to service instead');
    await audit.record({ ...actor(req), action: 'topology.window-cancelled', targetType: w.target_type, targetId: w.target_id, details: { windowId: w.id } });
    res.json({ ok: true });
  }));

  return r;
};
