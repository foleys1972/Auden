'use strict';
/** Recorder node registration (console users with integrations.manage on the recorder's org unit). */
const express = require('express');
const { db, tx } = require('../db');
const { need } = require('../auth');
const audit = require('../services/audit');
const { newToken } = require('./ingest');
const topology = require('../services/topology');
const types = require('../services/integration-types');
const secrets = require('../services/secrets');
const joins = require('../services/node-join');
const { wrap, HttpError, actor, id, str } = require('../http');

const PERM = 'integrations.manage';

module.exports = function recorderRoutes() {
  const r = express.Router();
  r.use(need(PERM));

  const load = async (req) => {
    const { rows: [rec] } = await db().query('SELECT * FROM recorders WHERE id = $1', [id(req.params.id)]);
    if (!rec || !req.access.can(PERM, rec.org_unit_id)) throw new HttpError(404, 'Recorder not found');
    return rec;
  };
  const requireAdministrator = (req) => {
    if (!req.access.grants.some((g) => g.role_name === 'Administrator')) throw new HttpError(403, 'Only an Administrator can restart a logger');
  };
  const checkGroup = async (groupId) => {
    const { rows: [g] } = await db().query('SELECT id FROM recording_groups WHERE id = $1', [groupId]);
    if (!g) throw new HttpError(400, 'Recording group not found');
    return g.id;
  };
  const checkIntegration = async (integrationId) => {
    if (integrationId == null) return null;
    const { rows: [i] } = await db().query('SELECT id, type FROM integrations WHERE id = $1', [integrationId]);
    if (!i) throw new HttpError(400, 'Integration not found');
    return i.id;
  };

  /**
   * A router's integrations: none = shared (takes calls from every integration), some = dedicated to those.
   * Only recording sources that come in through a router can be assigned.
   */
  const readRouterIntegrations = async (raw) => {
    if (raw == null) return [];
    if (!Array.isArray(raw)) throw new HttpError(400, 'integrationIds must be a list');
    const ids = [...new Set(raw.map(Number))];
    if (ids.some((x) => !Number.isInteger(x) || x < 1)) throw new HttpError(400, 'integrationIds must be integration ids');
    if (!ids.length) return [];
    const { rows } = await db().query('SELECT id, name, type, retired_at FROM integrations WHERE id = ANY($1::bigint[])', [ids]);
    if (rows.length !== ids.length) throw new HttpError(400, 'Integration not found');
    const bad = rows.filter((i) => !types.viaRouter(i.type) && !types.DIRECT_TYPES.includes(i.type));
    if (bad.length) throw new HttpError(400, `${bad.map((i) => i.name).join(', ')} does not send calls through a router`);
    const retired = rows.filter((i) => i.retired_at);
    if (retired.length) throw new HttpError(400, `${retired.map((i) => i.name).join(', ')} is retired`);
    return rows;
  };
  /** The integration types an admin allows this import manager to pull. One manager may handle several. */
  const readImportTypes = (b) => {
    const raw = Array.isArray(b.importTypes) ? b.importTypes : (b.importType ? [b.importType] : []);
    const chosen = [];
    for (const t of raw) {
      const v = String(t || '').trim();
      if (!v || chosen.includes(v)) continue;
      if (!types.importable(v)) throw new HttpError(400, 'An import manager can only handle Zoom, Microsoft Teams, Genesys Cloud or Bloomberg');
      chosen.push(v);
    }
    return chosen;
  };
  const setRouterIntegrations = async (c, routerId, ints) => {
    await c.query('DELETE FROM router_integrations WHERE router_id = $1', [routerId]);
    for (const i of ints) await c.query('INSERT INTO router_integrations (router_id, integration_id) VALUES ($1,$2)', [routerId, i.id]);
  };

  r.get('/', wrap(async (req, res) => {
    const { rows } = await db().query(
      `SELECT r.id, r.name, r.role, r.import_type, r.import_types, r.group_id, g.name AS group_name, r.mode, r.mode_reason, r.mode_set_at, r.max_sessions,
              r.org_unit_id, o.name AS org_unit_name, r.integration_id, i.name AS integration_name, r.token_hint,
              r.enabled, r.last_seen_at, r.status, r.created_at,
              (SELECT COUNT(*)::int FROM recordings x WHERE x.recorder_id = r.id) AS recordings,
              (SELECT MAX(x.archived_at) FROM recordings x WHERE x.recorder_id = r.id) AS last_recording_at,
              (SELECT COALESCE(json_agg(json_build_object('id', ii.id, 'name', ii.name, 'type', ii.type, 'status', ii.status) ORDER BY ii.name), '[]'::json)
                 FROM integrations ii WHERE ii.importer_id = r.id) AS imports,
              (SELECT COALESCE(json_agg(json_build_object('id', ii.id, 'name', ii.name, 'type', ii.type) ORDER BY ii.name), '[]'::json)
                 FROM router_integrations ri JOIN integrations ii ON ii.id = ri.integration_id WHERE ri.router_id = r.id) AS router_integrations
       FROM recorders r JOIN org_units o ON o.id = r.org_unit_id LEFT JOIN integrations i ON i.id = r.integration_id
       LEFT JOIN recording_groups g ON g.id = r.group_id
       WHERE r.org_unit_id = ANY($1::bigint[]) ORDER BY r.name`, [req.access.units(PERM)],
    );
    const now = Date.now();
    res.json({
      recorders: rows.map((x) => ({
        ...x,
        online: !!x.last_seen_at && now - new Date(x.last_seen_at).getTime() < topology.FRESH_MS,
      })),
    });
  }));

  /**
   * Registers a node: checks the request, then (inside the caller's transaction) creates it with a new token.
   * Used by "Register" and by approving a join request. @returns {Promise<(c) => Promise<{id:number, token:string}>>}
   */
  const prepareNode = async (req, b) => {
    const name = str(b.name, 'name', { required: true, max: 100 });
    const orgUnitId = id(b.orgUnitId, 'orgUnitId');
    if (!req.access.can(PERM, orgUnitId)) throw new HttpError(403, 'You cannot add recorders to that org unit');
    const { rows: [dup] } = await db().query('SELECT id FROM recorders WHERE lower(name) = lower($1)', [name]);
    if (dup) throw new HttpError(409, `A node called ${name} is already registered`);
    const integrationId = await checkIntegration(b.integrationId ? Number(b.integrationId) : null);
    // new nodes take a current role; Auden Transcription and Auden Review are now Auden Oversight
    const role = ['router', 'importer', 'oversight'].includes(b.role) ? b.role : ['transcriber', 'reviewer'].includes(b.role) ? 'oversight' : 'logger';
    const importTypes = role === 'importer' ? readImportTypes(b) : [];
    if (role === 'importer' && !importTypes.length) {
      throw new HttpError(400, 'Choose the integrations this import manager can handle. You can choose more than one.');
    }
    const groupId = role === 'logger' && b.groupId ? await checkGroup(Number(b.groupId)) : null;
    const maxSessions = Number(b.maxSessions) > 0 ? Math.floor(Number(b.maxSessions)) : 500;
    const routerInts = role === 'router' ? await readRouterIntegrations(b.integrationIds) : [];
    return async (c, extra = {}) => {
      const { rows: [rec] } = await c.query(
        `INSERT INTO recorders (name, org_unit_id, integration_id, role, group_id, max_sessions, token_hash, token_hint, import_type, import_types)
         VALUES ($1,$2,$3,$4,$5,$6,'pending','----',$7,$8) RETURNING id`,
        [name, orgUnitId, integrationId, role, groupId, maxSessions, importTypes.length === 1 ? importTypes[0] : null, role === 'importer' ? importTypes : null],
      );
      const t = newToken(rec.id);
      await c.query('UPDATE recorders SET token_hash = $2, token_hint = $3 WHERE id = $1', [rec.id, t.hash, t.hint]);
      if (role === 'router') await setRouterIntegrations(c, rec.id, routerInts);
      const allocation = role === 'router' ? { allocation: routerInts.length ? routerInts.map((i) => i.name) : 'shared' } : {};
      await audit.record({ ...actor(req), action: 'recorder.registered', targetType: 'recorder', targetId: rec.id,
        details: { name, role, orgUnitId, integrationId, groupId, maxSessions, importTypes, ...allocation, ...extra } }, c);
      return { id: rec.id, name, role, token: t.token };
    };
  };

  r.post('/', wrap(async (req, res) => {
    const create = await prepareNode(req, req.body || {});
    const out = await tx((c) => create(c));
    res.status(201).json({ id: out.id, token: out.token }); // the token is returned only here (and on rotation)
  }));

  // ------------------------------------------------------------ join requests from the SIPRec Node app
  r.get('/join-requests', wrap(async (req, res) => {
    await joins.expire();
    const { rows } = await db().query(
      `SELECT j.id, j.role, j.name, j.hostname, j.advertise_ip, j.local_ips, j.source_ip, j.app_version, j.code, j.status, j.reason,
              j.requested_at, j.decided_at, j.collected_at, j.recorder_id, u.username AS decided_by_name, r.name AS recorder_name
       FROM node_join_requests j LEFT JOIN users u ON u.id = j.decided_by LEFT JOIN recorders r ON r.id = j.recorder_id
       WHERE j.status = 'pending' OR j.decided_at > now() - interval '7 days' ORDER BY j.status = 'pending' DESC, j.requested_at DESC LIMIT 200`,
    );
    res.json({ requests: rows });
  }));

  const loadJoin = async (req) => {
    const { rows: [j] } = await db().query('SELECT * FROM node_join_requests WHERE id = $1', [id(req.params.jid)]);
    if (!j) throw new HttpError(404, 'Join request not found');
    if (j.status !== 'pending') throw new HttpError(409, `This request was already ${j.status}`);
    return j;
  };

  /** Approve: register the node (site, and the group, routers or capacity its role needs). The app collects the token. */
  r.post('/join-requests/:jid/approve', wrap(async (req, res) => {
    const j = await loadJoin(req);
    const b = req.body || {};
    const create = await prepareNode(req, { ...b, role: j.role, name: b.name || j.name });
    const out = await tx(async (c) => {
      const { rows: [still] } = await c.query("SELECT id FROM node_join_requests WHERE id = $1 AND status = 'pending' FOR UPDATE", [j.id]);
      if (!still) throw new HttpError(409, 'This request was decided by someone else');
      const node = await create(c, { joinRequest: j.id, hostname: j.hostname, requestedFrom: j.source_ip });
      await c.query(
        "UPDATE node_join_requests SET status = 'approved', recorder_id = $2, sealed_token = $3, decided_at = now(), decided_by = $4 WHERE id = $1",
        [j.id, node.id, secrets.seal({ token: node.token }), req.user.id],
      );
      return node;
    });
    res.json({ ok: true, recorderId: out.id, name: out.name }); // the token is not shown: the app collects it
  }));

  r.post('/join-requests/:jid/reject', wrap(async (req, res) => {
    const j = await loadJoin(req);
    const reason = str((req.body || {}).reason, 'reason', { max: 300 }) || null;
    await db().query("UPDATE node_join_requests SET status = 'rejected', reason = $2, decided_at = now(), decided_by = $3 WHERE id = $1 AND status = 'pending'", [j.id, reason, req.user.id]);
    await audit.record({ ...actor(req), action: 'recorder.join-rejected', targetType: 'join_request', targetId: j.id,
      details: { name: j.name, role: j.role, hostname: j.hostname, requestedFrom: j.source_ip, reason } });
    res.json({ ok: true });
  }));

  r.patch('/:id', wrap(async (req, res) => {
    const rec = await load(req);
    const b = req.body || {};
    const next = { name: rec.name, org_unit_id: rec.org_unit_id, integration_id: rec.integration_id, enabled: rec.enabled, group_id: rec.group_id, max_sessions: rec.max_sessions };
    if ('groupId' in b) next.group_id = rec.role === 'logger' && b.groupId ? await checkGroup(Number(b.groupId)) : null;
    if ('maxSessions' in b) {
      const m = Number(b.maxSessions);
      if (!Number.isInteger(m) || m < 1 || m > 10000) throw new HttpError(400, 'maxSessions must be 1-10000');
      next.max_sessions = m;
    }
    if ('name' in b) next.name = str(b.name, 'name', { required: true, max: 100 });
    if ('orgUnitId' in b) {
      next.org_unit_id = id(b.orgUnitId, 'orgUnitId');
      if (!req.access.can(PERM, next.org_unit_id)) throw new HttpError(403, 'You cannot move recorders to that org unit');
    }
    if ('integrationId' in b) next.integration_id = await checkIntegration(b.integrationId ? Number(b.integrationId) : null);
    if ('enabled' in b) next.enabled = !!b.enabled;
    let importTypes = null;
    if ('importTypes' in b || 'importType' in b) {
      if (rec.role !== 'importer') throw new HttpError(400, 'Only an import manager is assigned imports');
      importTypes = readImportTypes(b);
      if (!importTypes.length) throw new HttpError(400, 'Choose at least one integration this manager can import');
    }
    let routerInts = null;
    if ('integrationIds' in b) {
      if (rec.role !== 'router') throw new HttpError(400, 'Only routers are allocated to integrations');
      routerInts = await readRouterIntegrations(b.integrationIds);
    }
    const changed = Object.fromEntries(Object.keys(next).filter((k) => next[k] !== rec[k]).map((k) => [k, { from: rec[k], to: next[k] }]));
    await tx(async (c) => {
      await c.query('UPDATE recorders SET name=$2, org_unit_id=$3, integration_id=$4, enabled=$5, group_id=$6, max_sessions=$7, updated_at=now() WHERE id=$1',
        [rec.id, next.name, next.org_unit_id, next.integration_id, next.enabled, next.group_id, next.max_sessions]);
      if (importTypes) {
        const { rows: assigned } = await c.query('SELECT name, type FROM integrations WHERE importer_id = $1 ORDER BY name', [rec.id]);
        const blocked = assigned.filter((i) => !importTypes.includes(i.type));
        if (blocked.length) throw new HttpError(400, `${blocked.map((i) => i.name).join(', ')} is still assigned to this manager. Remove that assignment before taking it off.`);
        const from = Array.isArray(rec.import_types) && rec.import_types.length ? rec.import_types : (rec.import_type ? [rec.import_type] : []);
        if (JSON.stringify(from) !== JSON.stringify(importTypes)) changed.importTypes = { from, to: importTypes };
        await c.query('UPDATE recorders SET import_types = $2, import_type = $3 WHERE id = $1', [rec.id, importTypes, importTypes.length === 1 ? importTypes[0] : null]);
      }
      if (routerInts) {
        const { rows: before } = await c.query('SELECT i.name FROM router_integrations ri JOIN integrations i ON i.id = ri.integration_id WHERE ri.router_id = $1 ORDER BY i.name', [rec.id]);
        const from = before.length ? before.map((x) => x.name) : 'shared';
        const to = routerInts.length ? routerInts.map((i) => i.name).sort() : 'shared';
        if (JSON.stringify(from) !== JSON.stringify(to)) changed.allocation = { from, to };
        await setRouterIntegrations(c, rec.id, routerInts);
      }
    });
    await audit.record({ ...actor(req), action: 'recorder.updated', targetType: 'recorder', targetId: rec.id, details: changed });
    res.json({ ok: true });
  }));

  // what draining (or returning) this node would do — shown before the change is confirmed
  r.get('/:id/impact', wrap(async (req, res) => {
    const rec = await load(req);
    res.json(await topology.impact(rec.id, String(req.query.mode || 'draining'), { moveCalls: req.query.moveCalls === 'true' }));
  }));

  /** Drain / return to service. Unsafe drains (would stop recording) need confirm:true and a reason. */
  r.post('/:id/mode', wrap(async (req, res) => {
    const rec = await load(req);
    const mode = req.body.mode;
    if (!['active', 'draining'].includes(mode)) throw new HttpError(400, 'mode must be "draining" or "active"');
    // already draining: the one change left is to start moving its calls (a drain waiting on all-day lines)
    const startMoving = mode === 'draining' && rec.mode !== 'active' && rec.role === 'logger' && req.body.moveCalls === true && !rec.drain_move;
    if (!startMoving && (mode === rec.mode || (mode === 'draining' && rec.mode === 'maintenance'))) return res.json({ ok: true, mode: rec.mode });
    if (startMoving) {
      await db().query('UPDATE recorders SET drain_move = true WHERE id = $1', [rec.id]);
      await audit.record({ ...actor(req), action: 'topology.logger-move-calls', targetType: 'recorder', targetId: rec.id, details: { name: rec.name, mode: rec.mode } });
      return res.json({ ok: true, mode: rec.mode, moveCalls: true });
    }
    const reason = str(req.body.reason, 'reason', { required: mode === 'draining', max: 500 });
    // draining a logger can move its calls in progress to other loggers (planned, without a gap) instead of waiting
    const moveCalls = mode === 'draining' && rec.role === 'logger' && req.body.moveCalls === true;
    const imp = await topology.impact(rec.id, mode, { moveCalls });
    if (imp.blocking && req.body.confirm !== true) throw new HttpError(409, imp.warnings.join(' '), { impact: imp, needsConfirm: true });
    await tx(async (c) => {
      if (mode === 'active' && rec.role === 'logger') {
        const { rows: [upgrade] } = await c.query(
          "SELECT id, status FROM recorder_upgrade_requests WHERE recorder_id = $1 AND status IN ('delivered', 'installing') FOR UPDATE",
          [rec.id],
        );
        if (upgrade) throw new HttpError(409, 'A package is being installed on this logger; resolve the upgrade before returning it to service');
      }
      await topology.setRecorderMode(c, { recorder: rec, mode, reason: imp.blocking ? `${reason} [confirmed despite: ${imp.warnings[0]}]` : reason, user: req.user, ip: actor(req).ip, moveCalls });
      if (mode === 'active') {
        await c.query("UPDATE recorder_restart_requests SET status = 'cancelled' WHERE recorder_id = $1 AND status IN ('pending', 'delivered')", [rec.id]);
        const { rows: cancelled } = await c.query(
          "UPDATE recorder_upgrade_requests SET status = 'cancelled', error = 'Cancelled when the logger was returned to service' WHERE recorder_id = $1 AND status = 'pending' RETURNING id",
          [rec.id],
        );
        for (const request of cancelled) {
          await audit.record({ ...actor(req), action: 'logger.upgrade-cancelled', targetType: 'recorder', targetId: rec.id,
            details: { requestId: request.id, reason: 'logger returned to service before package delivery' } }, c);
        }
      }
    });
    res.json({ ok: true, mode, impact: imp });
  }));

  r.post('/:id/restart', wrap(async (req, res) => {
    requireAdministrator(req);
    const rec = await load(req);
    if (rec.role !== 'logger') throw new HttpError(400, 'Only loggers can be restarted from the console');
    const reason = str(req.body && req.body.reason, 'reason', { required: true, max: 500 });
    if (!req.body || req.body.confirm !== true) throw new HttpError(400, 'Confirm the logger restart before submitting');
    if (!topology.isOnline(rec)) throw new HttpError(409, 'This logger is offline; restart it through its host service manager');
    if (!(rec.status || {}).startedAt) throw new HttpError(409, 'This logger must be updated before the console can request a restart');
    await tx(async (c) => {
      const { rows: [locked] } = await c.query('SELECT * FROM recorders WHERE id = $1 FOR UPDATE', [rec.id]);
      if (!locked || locked.role !== 'logger') throw new HttpError(404, 'Logger not found');
      if (!topology.isOnline(locked)) throw new HttpError(409, 'This logger went offline; restart it through its host service manager');
      if (!(locked.status || {}).startedAt) throw new HttpError(409, 'This logger must be updated before the console can request a restart');
      const { rows: [upgrade] } = await c.query(
        "SELECT id FROM recorder_upgrade_requests WHERE recorder_id = $1 AND status IN ('pending', 'delivered', 'installing') FOR UPDATE",
        [locked.id],
      );
      if (upgrade) throw new HttpError(409, 'A software upgrade is already queued or installing on this logger');
      const impact = await topology.impact(locked.id, 'draining', { moveCalls: true });
      if (impact.blocking && req.body.confirmImpact !== true) {
        throw new HttpError(409, impact.warnings.join(' '), {
          impact, needsConfirm: true, code: 'RESTART_IMPACT_CONFIRMATION_REQUIRED',
        });
      }
      const { rows: [open] } = await c.query(
        "SELECT id FROM recorder_restart_requests WHERE recorder_id = $1 AND status IN ('pending', 'delivered') FOR UPDATE", [locked.id],
      );
      if (open) throw new HttpError(409, 'A restart is already pending for this logger');
      await topology.setRecorderMode(c, {
        recorder: locked, mode: 'draining', reason: `restart requested: ${reason}`, user: req.user, ip: actor(req).ip, moveCalls: true,
      });
      const { rows: [request] } = await c.query(
        `INSERT INTO recorder_restart_requests (recorder_id, requested_by, requested_instance, reason)
         VALUES ($1, $2, $3, $4) RETURNING id`,
        [locked.id, req.user.id, locked.status.startedAt, reason],
      );
      await audit.record({ ...actor(req), action: 'logger.restart-requested', targetType: 'recorder', targetId: locked.id,
        details: { name: locked.name, requestId: request.id, reason, activeCalls: Number((locked.status || {}).activeCalls) || 0,
          spoolSessions: Number((locked.status || {}).spoolSessions) || 0 } }, c);
    });
    res.status(202).json({ ok: true, status: 'pending' });
  }));

  r.post('/:id/rotate-token', wrap(async (req, res) => {
    const rec = await load(req);
    const t = newToken(rec.id);
    await db().query('UPDATE recorders SET token_hash = $2, token_hint = $3, updated_at = now() WHERE id = $1', [rec.id, t.hash, t.hint]);
    await audit.record({ ...actor(req), action: 'recorder.token-rotated', targetType: 'recorder', targetId: rec.id, details: { name: rec.name } });
    res.json({ token: t.token });
  }));

  r.delete('/:id', wrap(async (req, res) => {
    const rec = await load(req);
    const { rows: [n] } = await db().query('SELECT COUNT(*)::int AS n FROM recordings WHERE recorder_id = $1', [rec.id]);
    if (n.n) throw new HttpError(409, `This recorder captured ${n.n} recordings — disable it instead of deleting`);
    await db().query('DELETE FROM recorders WHERE id = $1', [rec.id]);
    await audit.record({ ...actor(req), action: 'recorder.deleted', targetType: 'recorder', targetId: rec.id, details: { name: rec.name } });
    res.json({ ok: true });
  }));

  return r;
};
