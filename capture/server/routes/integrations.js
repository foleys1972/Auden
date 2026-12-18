'use strict';
/**
 * Integrations (settings + server pool) and identity mappings to people.
 * Rights: integrations.manage on the integration's org unit; mapping an identity to a trader
 * also needs integrations.manage on the trader's org unit.
 */
const express = require('express');
const { db, tx } = require('../db');
const { need } = require('../auth');
const audit = require('../services/audit');
const correlation = require('../services/correlation');
const types = require('../services/integration-types');
const secrets = require('../services/secrets');
const identities = require('../services/identities');
const customFields = require('../services/custom-fields');
const topology = require('../services/topology');
const { wrap, HttpError, actor, id, str } = require('../http');

const PERM = 'integrations.manage';

function requireUnit(req, unitId, what = 'integrations here') {
  if (!req.access.can(PERM, unitId)) throw new HttpError(403, `You do not have permission to manage ${what}`);
}

async function loadIntegration(req, integrationId) {
  const { rows: [i] } = await db().query(
    `SELECT i.*, o.name AS org_unit_name, imp.name AS importer_name, tgt.name AS metadata_for_name, ru.username AS retired_by_name,
       (SELECT COUNT(*)::int FROM recordings x WHERE x.integration_id = i.id) AS recordings,
       (SELECT string_agg(w.name, ', ' ORDER BY w.name) FROM integrations w WHERE w.type = 'bt_wba' AND w.metadata_for_id = i.id) AS metadata_from
     FROM integrations i JOIN org_units o ON o.id = i.org_unit_id LEFT JOIN users ru ON ru.id = i.retired_by
     LEFT JOIN recorders imp ON imp.id = i.importer_id
     LEFT JOIN integrations tgt ON tgt.id = i.metadata_for_id
     WHERE i.id = $1`, [integrationId],
  );
  if (!i || !req.access.visibleUnits().includes(i.org_unit_id)) throw new HttpError(404, 'Integration not found');
  requireUnit(req, i.org_unit_id);
  return i;
}

/** Overall health from the pool: all up → connected, some → degraded, none → error. */
function rollup(i, eps) {
  if (!i.enabled) return { state: 'disabled', label: 'Disabled' };
  const pool = types.TYPES[i.type] && types.TYPES[i.type].pool;
  const live = eps.filter((e) => e.enabled);
  if (pool && !live.length) return { state: 'error', label: 'No servers configured' };
  if (pool) {
    const up = live.filter((e) => e.status === 'up').length;
    if (live.every((e) => e.status === 'unknown')) return { state: 'unknown', label: 'Connector not running yet' };
    if (up === live.length) return { state: 'up', label: `All ${up} servers up` };
    if (up > 0) return { state: 'degraded', label: `${up} of ${live.length} servers up` };
    return { state: 'down', label: 'All servers down' };
  }
  if (types.importable(i.type) && types.importEnabled(i.type, i.config)) {
    if (!i.importer_id) return { state: 'error', label: 'No import manager assigned' };
    const st = i.import_status || {};
    const fresh = i.last_seen_at && Date.now() - new Date(i.last_seen_at).getTime() < 3 * 60 * 1000 + 2000 * Number((i.config && i.config.pollSeconds) || 300);
    if (!i.last_seen_at) return { state: 'unknown', label: `Waiting for ${i.importer_name || 'the import server'}` };
    if (!fresh) return { state: 'down', label: `${i.importer_name || 'Import server'} has not reported since ${new Date(i.last_seen_at).toISOString().slice(0, 16).replace('T', ' ')}` };
    if (i.status === 'connected') return { state: 'up', label: st.detail || 'Importing' };
    return { state: i.status === 'error' ? 'down' : 'degraded', label: st.detail || i.status_detail || 'Import problems' };
  }
  return i.status === 'connected' ? { state: 'up', label: 'Connected' } : { state: 'unknown', label: 'Connector not running yet' };
}

/** An import server for an integration: must be a registered importer, and the type must be importable. */
/** The SIPREC integration a WBA feed enriches. Null clears the assignment. */
async function readMetadataFor(req, raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const sid = id(raw, 'metadataForId');
  const { rows: [s] } = await db().query('SELECT id, type, org_unit_id, retired_at FROM integrations WHERE id = $1', [sid]);
  if (!s || !types.isSiprec(s.type)) throw new HttpError(400, 'Choose a SIPREC integration');
  if (s.retired_at) throw new HttpError(400, 'That SIPREC integration is retired');
  if (!req.access.can(PERM, s.org_unit_id)) throw new HttpError(403, 'You do not have permission to manage that SIPREC integration');
  return s.id;
}

async function readImporter(type, importerId) {
  if (importerId === null || importerId === undefined || importerId === '') return null;
  if (!types.importable(type)) throw new HttpError(400, `${types.TYPES[type].label} is not imported by an import server`);
  const { rows: [x] } = await db().query("SELECT id, import_type, import_types FROM recorders WHERE id = $1 AND role = 'importer'", [Number(importerId)]);
  if (!x) throw new HttpError(400, 'Import manager not found');
  const allowed = Array.isArray(x.import_types) && x.import_types.length ? x.import_types : (x.import_type ? [x.import_type] : []);
  const wanted = types.TYPES[type].label;
  // No types chosen: the admin may assign any import. Types, once chosen, are the limit.
  if (allowed.length && !allowed.includes(type)) {
    const has = allowed.map((t) => types.TYPES[t] ? types.TYPES[t].label : t).join(', ');
    throw new HttpError(400, `That import manager is set up for ${has}, not ${wanted}.`);
  }
  return x.id;
}

/**
 * What an integration holds that must be kept, and what retiring it changes. Deletable only if it never recorded
 * anything: a recording (even one purged after its retention) keeps its integration as the record of its source.
 */
async function retireImpact(i) {
  const { rows: [n] } = await db().query(
    `SELECT (SELECT COUNT(*)::int FROM recordings WHERE integration_id = $1) AS recordings,
            (SELECT COUNT(*)::int FROM recordings WHERE integration_id = $1 AND status = 'archived') AS archived,
            (SELECT max(retention_until) FROM recordings WHERE integration_id = $1 AND status = 'archived') AS kept_until,
            (SELECT COUNT(DISTINCT li.recording_id)::int FROM legal_hold_items li JOIN legal_holds h ON h.id = li.hold_id JOIN recordings r ON r.id = li.recording_id
               WHERE r.integration_id = $1 AND h.status = 'active') AS on_hold,
            (SELECT COUNT(*)::int FROM trader_identities WHERE integration_id = $1 AND valid_to IS NULL) AS mappings,
            (SELECT COUNT(*)::int FROM trader_identities WHERE integration_id = $1) AS mappings_ever,
            (SELECT COALESCE(array_agg(g.name ORDER BY g.name), '{}') FROM recording_group_sources s JOIN recording_groups g ON g.id = s.group_id WHERE s.integration_id = $1) AS groups,
            (SELECT COALESCE(array_agg(w.name ORDER BY w.name), '{}') FROM integrations w WHERE w.metadata_for_id = $1) AS wba_feeds,
            (SELECT COUNT(*)::int FROM integration_endpoints WHERE integration_id = $1 AND enabled) AS servers`, [i.id],
  );
  // calls from it being recorded right now (the loggers' last heartbeats)
  const { rows: loggers } = await db().query("SELECT status FROM recorders WHERE role = 'logger' AND enabled AND last_seen_at > now() - interval '30 seconds'");
  const live = loggers.reduce((sum, l) => sum + ((l.status || {}).liveCalls || []).filter((c) => Number(c.sourceIntegrationId) === Number(i.id)).length, 0);
  return {
    retired: !!i.retired_at, recordings: n.recordings, archived: n.archived, keptUntil: n.kept_until, onHold: n.on_hold,
    mappings: n.mappings, mappingsEver: n.mappings_ever, groups: n.groups, wbaFeeds: n.wba_feeds, servers: n.servers, liveCalls: live,
    deletable: n.recordings === 0,
  };
}

function publicView(i, eps) {
  const { secrets: blob, ...rest } = i;
  return { ...rest, secretsSet: secrets.setFlags(blob), endpoints: eps, health: rollup(i, eps) };
}

function readEndpoint(type, b, partial = false) {
  const out = {};
  if (!partial || 'address' in b) {
    const err = types.validateEndpoint(type, b.address);
    if (err) throw new HttpError(400, err);
    out.address = String(b.address).trim();
  }
  if (!partial || 'name' in b) out.name = str(b.name, 'name', { max: 100 }) || out.address || 'server';
  if (!partial || 'priority' in b) {
    const p = b.priority === undefined || b.priority === '' ? 1 : Number(b.priority);
    if (!Number.isInteger(p) || p < 1 || p > 99) throw new HttpError(400, 'priority must be 1-99');
    out.priority = p;
  }
  if (!partial || 'enabled' in b) out.enabled = b.enabled === undefined ? true : !!b.enabled;
  return out;
}

function readPoolMode(type, mode) {
  const pool = types.TYPES[type].pool;
  if (!pool) return 'none';
  const m = mode || pool.defaultMode;
  if (!pool.modes.includes(m)) throw new HttpError(400, `Pool mode for ${types.TYPES[type].label} must be one of ${pool.modes.join(', ')}`);
  return m;
}

module.exports = function integrationRoutes() {
  const r = express.Router();
  const idr = express.Router();

  // ------------------------------------------------------------ catalogue & integrations
  r.get('/types', need(PERM), (req, res) => res.json({ types: types.catalogue(), modes: types.MODES }));

  r.get('/', need(PERM), wrap(async (req, res) => {
    const units = req.access.units(PERM);
    const { rows } = await db().query(
      `SELECT i.*, o.name AS org_unit_name, imp.name AS importer_name, tgt.name AS metadata_for_name,
         (SELECT string_agg(w.name, ', ' ORDER BY w.name) FROM integrations w WHERE w.type = 'bt_wba' AND w.metadata_for_id = i.id) AS metadata_from,
         (SELECT COUNT(*)::int FROM recordings x WHERE x.integration_id = i.id AND x.source_ref IS NOT NULL) AS imported,
         (SELECT COUNT(*)::int FROM recordings x WHERE x.integration_id = i.id) AS recordings,
         (SELECT COUNT(*)::int FROM trader_identities t WHERE t.integration_id = i.id AND t.valid_to IS NULL) AS identities,
         (SELECT COUNT(*)::int FROM identity_sightings s WHERE s.integration_id = i.id AND NOT EXISTS (
            SELECT 1 FROM trader_identities t WHERE t.integration_id = s.integration_id AND t.kind = s.kind
              AND t.value_norm = s.value_norm AND t.valid_to IS NULL)) AS unmapped
       FROM integrations i JOIN org_units o ON o.id = i.org_unit_id LEFT JOIN recorders imp ON imp.id = i.importer_id
       LEFT JOIN integrations tgt ON tgt.id = i.metadata_for_id
       WHERE i.org_unit_id = ANY($1::bigint[]) ORDER BY i.name`, [units],
    );
    const { rows: eps } = await db().query('SELECT * FROM integration_endpoints WHERE integration_id = ANY($1::bigint[]) ORDER BY priority, name', [rows.map((x) => x.id)]);
    res.json({ integrations: rows.map((i) => publicView(i, eps.filter((e) => e.integration_id === i.id))) });
  }));

  r.post('/', need(PERM), wrap(async (req, res) => {
    const b = req.body || {};
    if (!types.TYPES[b.type]) throw new HttpError(400, 'Choose an integration type');
    const name = str(b.name, 'name', { required: true, max: 120 });
    const orgUnitId = id(b.orgUnitId, 'orgUnitId');
    requireUnit(req, orgUnitId, 'integrations for that org unit');
    const v = types.validate(b.type, b.config, b.secrets, { creating: true });
    if (v.errors) throw new HttpError(400, v.errors.join('; '), { errors: v.errors });
    const poolMode = readPoolMode(b.type, b.poolMode);
    const endpoints = (b.endpoints || []).map((e) => readEndpoint(b.type, e));
    const importerId = await readImporter(b.type, b.importerId);
    const out = await tx(async (c) => {
      const { rows: [i] } = await c.query(
        `INSERT INTO integrations (type, name, org_unit_id, enabled, pool_mode, config, secrets, importer_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [b.type, name, orgUnitId, !!b.enabled, poolMode, v.config, Object.keys(v.secrets).length ? secrets.seal(v.secrets) : null, importerId],
      );
      for (const e of endpoints) {
        await c.query('INSERT INTO integration_endpoints (integration_id, name, address, priority, enabled) VALUES ($1,$2,$3,$4,$5)',
          [i.id, e.name, e.address, e.priority, e.enabled]);
      }
      await audit.record({ ...actor(req), action: 'integration.created', targetType: 'integration', targetId: i.id,
        details: { name, type: b.type, orgUnitId, poolMode, config: v.config, secretsSet: Object.keys(v.secrets), endpoints } }, c);
      return i;
    });
    res.status(201).json({ id: out.id });
  }));

  r.get('/:id', need(PERM), wrap(async (req, res) => {
    const i = await loadIntegration(req, id(req.params.id));
    const { rows: eps } = await db().query('SELECT * FROM integration_endpoints WHERE integration_id = $1 ORDER BY priority, name', [i.id]);
    // the routers its PBX / SBC / CUCM sends calls to: those dedicated to it, and shared ones unless it accepts dedicated only
    const viaRouter = types.viaRouter(i.type) || types.DIRECT_TYPES.includes(i.type);
    res.json({ ...publicView(i, eps), routers: viaRouter ? await topology.routersFor(i.id) : null,
      recording: types.isRecordingSource(i.type) ? await topology.loggersFor(i.id) : undefined });
  }));

  r.patch('/:id', need(PERM), wrap(async (req, res) => {
    const i = await loadIntegration(req, id(req.params.id));
    const b = req.body || {};
    const next = { name: i.name, org_unit_id: i.org_unit_id, enabled: i.enabled, pool_mode: i.pool_mode, config: i.config, secrets: i.secrets, importer_id: i.importer_id, metadata_for_id: i.metadata_for_id };
    if ('name' in b) next.name = str(b.name, 'name', { required: true, max: 120 });
    if ('importerId' in b) next.importer_id = await readImporter(i.type, b.importerId);
    if ('metadataForId' in b) {
      if (i.type !== 'bt_wba') throw new HttpError(400, 'Only a WBA integration is assigned to a SIPREC integration');
      next.metadata_for_id = await readMetadataFor(req, b.metadataForId);
    }
    if ('orgUnitId' in b) { next.org_unit_id = id(b.orgUnitId, 'orgUnitId'); requireUnit(req, next.org_unit_id, 'integrations for that org unit'); }
    if ('enabled' in b) {
      if (b.enabled && i.retired_at) throw new HttpError(409, 'This integration is retired. Reinstate it first.');
      next.enabled = !!b.enabled;
    }
    if ('poolMode' in b) next.pool_mode = readPoolMode(i.type, b.poolMode);
    let secretsChanged = [];
    if ('config' in b || 'secrets' in b) {
      const v = types.validate(i.type, 'config' in b ? b.config : i.config, b.secrets, { creating: false, secretsSet: secrets.setFlags(i.secrets) });
      if (v.errors) throw new HttpError(400, v.errors.join('; '), { errors: v.errors });
      next.config = v.config;
      secretsChanged = Object.keys(v.secrets);
      if (secretsChanged.length) next.secrets = secrets.seal({ ...secrets.open(i.secrets), ...v.secrets });
    }
    await db().query(
      'UPDATE integrations SET name=$2, org_unit_id=$3, enabled=$4, pool_mode=$5, config=$6, secrets=$7, importer_id=$8, metadata_for_id=$9, updated_at=now() WHERE id=$1',
      [i.id, next.name, next.org_unit_id, next.enabled, next.pool_mode, next.config, next.secrets, next.importer_id, next.metadata_for_id],
    );
    if (i.type === 'bt_wba' && next.metadata_for_id && String(next.metadata_for_id) !== String(i.metadata_for_id)) {
      const { rows: waiting } = await db().query('SELECT id FROM source_calls WHERE integration_id = $1 AND recording_id IS NULL', [i.id]);
      for (const row of waiting) await correlation.matchCall(row.id);
    }
    const changed = {};
    for (const k of ['name', 'org_unit_id', 'enabled', 'pool_mode']) if (next[k] !== i[k]) changed[k] = { from: i[k], to: next[k] };
    if (String(next.importer_id) !== String(i.importer_id)) changed.importer_id = { from: i.importer_id, to: next.importer_id };
    if (String(next.metadata_for_id) !== String(i.metadata_for_id)) changed.metadata_for_id = { from: i.metadata_for_id, to: next.metadata_for_id };
    if (JSON.stringify(next.config) !== JSON.stringify(i.config)) changed.config = { from: i.config, to: next.config };
    if (secretsChanged.length) changed.secretsChanged = secretsChanged; // names only — never values
    await audit.record({ ...actor(req), action: 'integration.updated', targetType: 'integration', targetId: i.id, details: changed });
    res.json({ ok: true });
  }));

  r.delete('/:id', need(PERM), wrap(async (req, res) => {
    const i = await loadIntegration(req, id(req.params.id));
    const imp = await retireImpact(i);
    // anything it recorded must be kept for its retention period: such an integration is retired, never deleted
    if (!imp.deletable) {
      throw new HttpError(409, `${i.name} has ${imp.recordings} recording(s), kept until ${imp.keptUntil ? imp.keptUntil.toISOString().slice(0, 10) : 'their retention ends'}${imp.onHold ? ` (${imp.onHold} on legal hold)` : ''}. Retire it instead of deleting it.`);
    }
    if (String((req.body || {}).confirmName || '').trim() !== i.name) throw new HttpError(400, 'Type the name of the integration to confirm');
    await tx(async (c) => {
      // a never-used integration: its identity mappings (and their history) go with it
      const { rowCount: mappings } = await c.query('DELETE FROM trader_identities WHERE integration_id = $1', [i.id]);
      await c.query('UPDATE integrations SET metadata_for_id = NULL WHERE metadata_for_id = $1', [i.id]);
      await c.query('UPDATE recorders SET integration_id = NULL WHERE integration_id = $1', [i.id]);
      await c.query('DELETE FROM integrations WHERE id = $1', [i.id]);
      await audit.record({ ...actor(req), action: 'integration.deleted', targetType: 'integration', targetId: i.id, details: { name: i.name, type: i.type, mappingsRemoved: mappings } }, c);
    });
    res.json({ ok: true });
  }));

  /** What retiring (or deleting) this integration would do: shown before it is confirmed. */
  r.get('/:id/retire-impact', need(PERM), wrap(async (req, res) => {
    const i = await loadIntegration(req, id(req.params.id));
    res.json(await retireImpact(i));
  }));

  /**
   * Retire: stop capturing from this integration and keep everything it captured. It is disabled, leaves its
   * recording groups (routers refuse its sources' new calls; calls in progress finish), its servers are disabled,
   * WBA feeds stop enriching it, and its current identity mappings end now (history kept, so past recordings still
   * show who they belong to). Recordings, retention, legal holds, search and replay are unchanged.
   */
  r.post('/:id/retire', need(PERM), wrap(async (req, res) => {
    const i = await loadIntegration(req, id(req.params.id));
    if (i.retired_at) throw new HttpError(409, 'This integration is already retired');
    const reason = str((req.body || {}).reason, 'reason', { required: true, max: 500 });
    if (String((req.body || {}).confirmName || '').trim() !== i.name) throw new HttpError(400, 'Type the name of the integration to confirm');
    const imp = await retireImpact(i);
    const done = await tx(async (c) => {
      const { rows: groups } = await c.query(
        'DELETE FROM recording_group_sources s USING recording_groups g WHERE s.integration_id = $1 AND g.id = s.group_id RETURNING g.name', [i.id],
      );
      const { rowCount: servers } = await c.query('UPDATE integration_endpoints SET enabled = false, updated_at = now() WHERE integration_id = $1 AND enabled', [i.id]);
      const { rowCount: mappings } = await c.query('UPDATE trader_identities SET valid_to = now() WHERE integration_id = $1 AND valid_to IS NULL', [i.id]);
      const { rows: feeds } = await c.query('UPDATE integrations SET metadata_for_id = NULL, updated_at = now() WHERE metadata_for_id = $1 RETURNING name', [i.id]);
      await c.query(
        'UPDATE integrations SET enabled = false, metadata_for_id = NULL, retired_at = now(), retired_by = $2, retired_reason = $3, updated_at = now() WHERE id = $1',
        [i.id, req.user.id, reason],
      );
      const details = { name: i.name, type: i.type, reason, groupsLeft: groups.map((g) => g.name), serversDisabled: servers, mappingsEnded: mappings,
        wbaFeedsUnassigned: feeds.map((f) => f.name), recordingsKept: imp.recordings, keptUntil: imp.keptUntil, onHold: imp.onHold };
      await audit.record({ ...actor(req), action: 'integration.retired', targetType: 'integration', targetId: i.id, details }, c);
      return details;
    });
    res.json({ ok: true, ...done });
  }));

  /** Reinstate a retired integration. It comes back disabled, with no recording group and no current mappings. */
  r.post('/:id/reinstate', need(PERM), wrap(async (req, res) => {
    const i = await loadIntegration(req, id(req.params.id));
    if (!i.retired_at) throw new HttpError(409, 'This integration is not retired');
    await db().query('UPDATE integrations SET retired_at = NULL, retired_by = NULL, retired_reason = NULL, updated_at = now() WHERE id = $1', [i.id]);
    await audit.record({ ...actor(req), action: 'integration.reinstated', targetType: 'integration', targetId: i.id,
      details: { name: i.name, retiredAt: i.retired_at, retiredReason: i.retired_reason } });
    res.json({ ok: true });
  }));

  // ------------------------------------------------------------ router allocation
  /**
   * This integration's own routers: { routerIds: [...] }. Empty = it uses the shared routers. A router may serve
   * several integrations; this changes only whether it serves this one. A router left with no integration joins
   * the shared routers, so that needs { confirmShared: true } (the refusal names those routers first).
   */
  r.put('/:id/routers', need(PERM), wrap(async (req, res) => {
    const i = await loadIntegration(req, id(req.params.id));
    if (!types.viaRouter(i.type) && !types.DIRECT_TYPES.includes(i.type)) throw new HttpError(400, `${types.TYPES[i.type].label} does not send calls through a router`);
    const raw = (req.body || {}).routerIds;
    if (!Array.isArray(raw)) throw new HttpError(400, 'routerIds must be a list');
    const want = [...new Set(raw.map(Number))];
    if (want.length && i.retired_at) throw new HttpError(409, 'This integration is retired. Reinstate it first.');
    const { rows: routers } = await db().query(
      `SELECT r.id, r.name, r.org_unit_id,
              (SELECT COALESCE(array_agg(x.integration_id), '{}') FROM router_integrations x WHERE x.router_id = r.id) AS ints
       FROM recorders r WHERE r.role = 'router' AND (r.id = ANY($1::bigint[]) OR EXISTS (SELECT 1 FROM router_integrations x WHERE x.router_id = r.id AND x.integration_id = $2))`,
      [want, i.id],
    );
    if (want.some((rid) => !routers.some((r) => Number(r.id) === rid))) throw new HttpError(400, 'Router not found');
    const has = (r) => r.ints.map(Number).includes(Number(i.id));
    const add = routers.filter((r) => want.includes(Number(r.id)) && !has(r));
    const drop = routers.filter((r) => !want.includes(Number(r.id)) && has(r));
    for (const r of [...add, ...drop]) if (!req.access.can(PERM, r.org_unit_id)) throw new HttpError(403, `You cannot manage router ${r.name}`);
    const orphaned = drop.filter((r) => r.ints.length === 1);
    if (orphaned.length && (req.body || {}).confirmShared !== true) {
      const one = orphaned.length === 1;
      throw new HttpError(409, `${orphaned.map((r) => r.name).join(', ')} serve${one ? 's' : ''} only this integration. Without it ${one ? 'it joins' : 'they join'} the shared routers and take${one ? 's' : ''} calls from every integration that has no routers of its own.`,
        { needsConfirm: true, becomeShared: orphaned.map((r) => r.name) });
    }
    await tx(async (c) => {
      for (const r of add) await c.query('INSERT INTO router_integrations (router_id, integration_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [r.id, i.id]);
      for (const r of drop) await c.query('DELETE FROM router_integrations WHERE router_id = $1 AND integration_id = $2', [r.id, i.id]);
      if (add.length || drop.length) {
        await audit.record({ ...actor(req), action: 'integration.routers-allocated', targetType: 'integration', targetId: i.id,
          details: { added: add.map((r) => r.name), removed: drop.map((r) => r.name) } }, c);
      }
    });
    res.json({ ok: true, routers: await topology.routersFor(i.id) });
  }));

  // ------------------------------------------------------------ server pool
  r.post('/:id/endpoints', need(PERM), wrap(async (req, res) => {
    const i = await loadIntegration(req, id(req.params.id));
    if (i.retired_at) throw new HttpError(409, 'This integration is retired. Reinstate it to add servers.');
    const e = readEndpoint(i.type, req.body || {});
    const { rows: [row] } = await db().query(
      'INSERT INTO integration_endpoints (integration_id, name, address, priority, enabled) VALUES ($1,$2,$3,$4,$5) RETURNING *',
      [i.id, e.name, e.address, e.priority, e.enabled],
    );
    await audit.record({ ...actor(req), action: 'integration.server-added', targetType: 'integration', targetId: i.id, details: e });
    res.status(201).json(row);
  }));

  r.patch('/:id/endpoints/:eid', need(PERM), wrap(async (req, res) => {
    const i = await loadIntegration(req, id(req.params.id));
    const { rows: [before] } = await db().query('SELECT * FROM integration_endpoints WHERE id = $1 AND integration_id = $2', [id(req.params.eid), i.id]);
    if (!before) throw new HttpError(404, 'Server not found');
    const e = { ...before, ...readEndpoint(i.type, req.body || {}, true) };
    await db().query('UPDATE integration_endpoints SET name=$2, address=$3, priority=$4, enabled=$5, updated_at=now() WHERE id=$1',
      [before.id, e.name, e.address, e.priority, e.enabled]);
    const changed = Object.fromEntries(['name', 'address', 'priority', 'enabled'].filter((k) => before[k] !== e[k]).map((k) => [k, { from: before[k], to: e[k] }]));
    await audit.record({ ...actor(req), action: 'integration.server-updated', targetType: 'integration', targetId: i.id, details: { server: before.name, ...changed } });
    res.json({ ok: true });
  }));

  r.delete('/:id/endpoints/:eid', need(PERM), wrap(async (req, res) => {
    const i = await loadIntegration(req, id(req.params.id));
    const { rows: [e] } = await db().query('DELETE FROM integration_endpoints WHERE id = $1 AND integration_id = $2 RETURNING name, address', [id(req.params.eid), i.id]);
    if (!e) throw new HttpError(404, 'Server not found');
    await audit.record({ ...actor(req), action: 'integration.server-removed', targetType: 'integration', targetId: i.id, details: e });
    res.json({ ok: true });
  }));

  // ------------------------------------------------------------ identity mappings
  r.get('/:id/identities', need(PERM), wrap(async (req, res) => {
    const i = await loadIntegration(req, id(req.params.id));
    const params = [i.id];
    let where = 'm.integration_id = $1';
    if (req.query.history !== 'true') where += ' AND m.valid_to IS NULL';
    if (req.query.q) { params.push(`%${req.query.q}%`); where += ` AND (m.value ILIKE $2 OR t.display_name ILIKE $2 OR t.login ILIKE $2)`; }
    const { rows } = await db().query(
      `SELECT m.*, t.display_name AS trader_name, t.login AS trader_login, o.name AS trader_org_unit,
              cu.username AS created_by_name, eu.username AS ended_by_name,
              EXISTS (SELECT 1 FROM recordings r WHERE r.identity_id = m.id) AS used
       FROM trader_identities m JOIN traders t ON t.id = m.trader_id JOIN org_units o ON o.id = t.org_unit_id
       LEFT JOIN users cu ON cu.id = m.created_by LEFT JOIN users eu ON eu.id = m.ended_by
       WHERE ${where} ORDER BY lower(m.value), m.valid_from DESC LIMIT 2000`, params,
    );
    res.json({ identities: rows });
  }));

  const loadTrader = async (req, traderId) => {
    const { rows: [t] } = await db().query('SELECT id, org_unit_id, display_name, login, left_at FROM traders WHERE id = $1', [traderId]);
    if (!t || !req.access.visibleUnits().includes(t.org_unit_id)) throw new HttpError(404, 'Trader not found');
    requireUnit(req, t.org_unit_id, `identities for people in that org unit`);
    if (t.left_at) throw new HttpError(409, `${t.display_name} has left the organisation — identities can’t be given to a leaver`);
    return t;
  };

  r.post('/:id/identities', need(PERM), wrap(async (req, res) => {
    const i = await loadIntegration(req, id(req.params.id));
    const b = req.body || {};
    const t = await loadTrader(req, id(b.traderId, 'traderId'));
    const row = await tx(async (c) => {
      const m = await identities.create(c, { integration: i, traderId: t.id, kind: b.kind, value: b.value, validFrom: b.validFrom, userId: req.user.id });
      await audit.record({ ...actor(req), action: 'identity.mapped', targetType: 'integration', targetId: i.id,
        details: { kind: m.kind, value: m.value, trader: t.login, validFrom: m.valid_from, calls: m.attributed } }, c);
      return m;
    });
    res.status(201).json(row);
  }));

  /** Bulk import: rows of {kind, value, trader (login)}. dryRun validates without saving; otherwise all-or-nothing. */
  r.post('/:id/identities/import', need(PERM), wrap(async (req, res) => {
    const i = await loadIntegration(req, id(req.params.id));
    const b = req.body || {};
    const rows = Array.isArray(b.rows) ? b.rows.slice(0, 5000) : [];
    if (!rows.length) throw new HttpError(400, 'Nothing to import');
    const { rows: traders } = await db().query('SELECT id, lower(login) AS login, org_unit_id, display_name FROM traders');
    const byLogin = new Map(traders.map((t) => [t.login, t]));
    const results = [];
    let failed = 0;
    await tx(async (c) => {
      for (const [n, row] of rows.entries()) {
        await c.query('SAVEPOINT row_sp');
        try {
          const t = byLogin.get(String(row.trader || '').trim().toLowerCase());
          if (!t) throw new HttpError(400, `no trader with login "${row.trader}"`);
          if (!req.access.can(PERM, t.org_unit_id)) throw new HttpError(403, `${t.display_name} is outside the org units you manage`);
          const m = await identities.create(c, { integration: i, traderId: t.id, kind: String(row.kind || '').trim(), value: row.value, validFrom: b.validFrom, userId: req.user.id });
          results.push({ line: n + 1, ok: true, trader: t.display_name, kind: m.kind, value: m.value });
          await c.query('RELEASE SAVEPOINT row_sp');
        } catch (err) {
          await c.query('ROLLBACK TO SAVEPOINT row_sp');
          failed++;
          results.push({ line: n + 1, ok: false, error: err.message, ...row });
        }
      }
      if (b.dryRun || failed) throw Object.assign(new Error('rollback'), { rollback: true });
      await audit.record({ ...actor(req), action: 'identity.imported', targetType: 'integration', targetId: i.id, details: { rows: rows.length } }, c);
    }).catch((err) => { if (!err.rollback) throw err; });
    res.json({ dryRun: !!b.dryRun || failed > 0, imported: b.dryRun || failed ? 0 : rows.length, failed, results });
  }));

  r.get('/:id/unmapped', need(PERM), wrap(async (req, res) => {
    const i = await loadIntegration(req, id(req.params.id));
    const { rows } = await db().query(
      `SELECT s.* FROM identity_sightings s WHERE s.integration_id = $1 AND NOT EXISTS (
         SELECT 1 FROM trader_identities t WHERE t.integration_id = s.integration_id AND t.kind = s.kind
           AND t.value_norm = s.value_norm AND t.valid_to IS NULL)
       ORDER BY s.last_seen DESC LIMIT 1000`, [i.id],
    );
    res.json({ unmapped: rows });
  }));

  // calls reported by this integration's connector, with their match to a recording
  r.get('/:id/calls', need(PERM), wrap(async (req, res) => {
    const i = await loadIntegration(req, id(req.params.id));
    const params = [i.id];
    let where = 's.integration_id = $1';
    if (req.query.status === 'matched') where += ' AND s.recording_id IS NOT NULL';
    if (req.query.status === 'unmatched') where += ' AND s.recording_id IS NULL';
    const { rows } = await db().query(
      `SELECT s.*, r.uuid AS recording_uuid, (SELECT COUNT(*)::int FROM call_events e WHERE e.integration_id = s.integration_id AND e.call_ref = s.call_ref) AS events
       FROM source_calls s LEFT JOIN recordings r ON r.id = s.recording_id WHERE ${where} ORDER BY s.start_time DESC LIMIT 300`, params,
    );
    res.json({ calls: rows, cursor: i.cursor_at, status: i.status, statusDetail: i.status_detail });
  }));

  // ------------------------------------------------------------ custom fields (per integration)
  const CDR_COLUMNS = [
    'callingPartyNumber', 'originalCalledPartyNumber', 'finalCalledPartyNumber', 'lastRedirectDn', 'huntPilotDN', 'huntPilotPattern',
    'callingPartyNumberPartition', 'originalCalledPartyNumberPartition', 'finalCalledPartyNumberPartition', 'origDeviceName', 'destDeviceName',
    'origIpv4v6Addr', 'destIpv4v6Addr', 'callingPartyUnicodeLoginUserID', 'finalCalledPartyUnicodeLoginUserID', 'origCause_value', 'destCause_value',
    'origCalledPartyRedirectReason', 'lastRedirectRedirectReason', 'origCallTerminationOnBehalfOf', 'destCallTerminationOnBehalfOf',
    'duration', 'authCodeDescription', 'authorizationLevel', 'clientMatterCode', 'comment', 'outpulsedCallingPartyNumber', 'outpulsedCalledPartyNumber',
    'callingPartyNumber_uri', 'finalCalledPartyNumber_uri', 'globalCallID_callId', 'pkid', 'wasCallQueued', 'totalWaitTimeInQueue',
    'originalCalledPartyPattern', 'finalCalledPartyPattern', 'lastRedirectingPartyPattern', 'origDeviceType', 'destDeviceType',
  ];
  const SUGGEST = {
    cdr: CDR_COLUMNS,
    sip_header: ['Cisco-Guid', 'Session-ID', 'P-Asserted-Identity', 'Remote-Party-ID', 'Diversion', 'History-Info', 'Referred-By', 'User-Agent', 'Call-Info'],
    cisco_param: ['x-nearenddevice', 'x-nearendaddr', 'x-farenddevice', 'x-farendaddr', 'x-nearendclusterid', 'x-farendclusterid', 'x-refci', 'x-farendrefci'],
    siprec: ['caller.name', 'caller.aor', 'caller.number', 'callee.name', 'callee.aor', 'callee.number', 'recordingSessionId'],
    wba: ['call_ref', 'login', 'turret', 'local_extension', 'remote_extension', 'direction', 'last_state', 'sip_call_id'],
    import: [],
  };

  const readField = (b, integ) => {
    const errors = customFields.validate(b, integ.type);
    if (errors.length) throw new HttpError(400, errors.join('; '));
    return {
      key: String(b.key).trim(), label: String(b.label).trim(), source: b.source, path: String(b.path).trim(),
      extract: b.extract ? String(b.extract) : null, searchable: b.searchable !== false, position: Number(b.position) || 0,
    };
  };

  r.get('/:id/fields', need(PERM), wrap(async (req, res) => {
    const i = await loadIntegration(req, id(req.params.id));
    const sources = customFields.SOURCES_BY_TYPE(i.type);
    res.json({ fields: await customFields.definitions(i.id), sources, suggestions: Object.fromEntries(sources.map((s) => [s, SUGGEST[s] || []])) });
  }));

  r.post('/:id/fields', need(PERM), wrap(async (req, res) => {
    const i = await loadIntegration(req, id(req.params.id));
    const f = readField(req.body || {}, i);
    const { rows: [row] } = await db().query(
      `INSERT INTO integration_fields (integration_id, key, label, source, path, extract, searchable, position) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [i.id, f.key, f.label, f.source, f.path, f.extract, f.searchable, f.position],
    ).catch((err) => { if (err.code === '23505') throw new HttpError(409, `This integration already has a field "${f.key}"`); throw err; });
    await audit.record({ ...actor(req), action: 'integration.field-created', targetType: 'integration', targetId: i.id, details: f });
    res.status(201).json(row);
  }));

  r.patch('/:id/fields/:fid', need(PERM), wrap(async (req, res) => {
    const i = await loadIntegration(req, id(req.params.id));
    const { rows: [cur] } = await db().query('SELECT * FROM integration_fields WHERE id = $1 AND integration_id = $2', [id(req.params.fid), i.id]);
    if (!cur) throw new HttpError(404, 'Field not found');
    const f = readField({ ...cur, ...(req.body || {}), key: cur.key }, i); // the key is fixed once values exist
    const { rows: [row] } = await db().query(
      'UPDATE integration_fields SET label=$2, source=$3, path=$4, extract=$5, searchable=$6, position=$7, updated_at=now() WHERE id=$1 RETURNING *',
      [cur.id, f.label, f.source, f.path, f.extract, f.searchable, f.position],
    );
    await audit.record({ ...actor(req), action: 'integration.field-updated', targetType: 'integration', targetId: i.id, details: { key: cur.key, before: { label: cur.label, source: cur.source, path: cur.path, extract: cur.extract }, after: f } });
    res.json(row);
  }));

  r.delete('/:id/fields/:fid', need(PERM), wrap(async (req, res) => {
    const i = await loadIntegration(req, id(req.params.id));
    const { rows: [f] } = await db().query('DELETE FROM integration_fields WHERE id = $1 AND integration_id = $2 RETURNING key, label', [id(req.params.fid), i.id]);
    if (!f) throw new HttpError(404, 'Field not found');
    await audit.record({ ...actor(req), action: 'integration.field-deleted', targetType: 'integration', targetId: i.id, details: f });
    res.json({ ok: true });
  }));

  /** Tries a mapping against the integration's most recent data (latest CDR, call record or archived recording). */
  r.post('/:id/fields/preview', need(PERM), wrap(async (req, res) => {
    const i = await loadIntegration(req, id(req.params.id));
    const b = req.body || {};
    const def = { key: 'preview', source: b.source, path: String(b.path || ''), extract: b.extract || null };
    let ctx = null;
    let from = null;
    if (b.source === 'cdr') {
      const { rows: [c] } = await db().query('SELECT fields, originated_at FROM cdr_records WHERE integration_id = $1 ORDER BY id DESC LIMIT 1', [i.id]);
      if (c) { ctx = { cdr: c.fields }; from = `latest CDR record (${c.originated_at ? new Date(c.originated_at).toISOString() : 'no time'})`; }
    } else if (b.source === 'wba') {
      const { rows: [c] } = await db().query('SELECT * FROM source_calls WHERE integration_id = $1 ORDER BY id DESC LIMIT 1', [i.id]);
      if (c) { ctx = { wba: c }; from = `latest WBA call (${c.call_ref})`; }
    } else {
      const { rows: [rec] } = await db().query('SELECT archive_key, start_time FROM recordings WHERE integration_id = $1 AND status = \'archived\' ORDER BY id DESC LIMIT 1', [i.id]);
      if (rec) {
        try {
          const manifest = JSON.parse(require('fs').readFileSync(await require('../services/archive-store').abs(`${rec.archive_key}/metadata.json`), 'utf8'));
          ctx = customFields.archiveContext(manifest);
          from = `latest recording (${new Date(rec.start_time).toISOString()})`;
        } catch { /* manifest unreadable */ }
      }
    }
    if (!ctx) return res.json({ value: null, from: null, note: 'No data from this integration yet to try the field on.' });
    let value = null;
    try { value = customFields.extract(def, customFields.raw(def, ctx)); } catch { value = null; }
    res.json({ value, from, note: value === null ? 'No value in that data (the field is empty, missing, or the pattern did not match).' : null });
  }));

  // ------------------------------------------------------------ CUCM CDR import
  r.get('/:id/cdr', need(PERM), wrap(async (req, res) => {
    const i = await loadIntegration(req, id(req.params.id));
    const { rows } = await db().query(
      `SELECT c.id, c.pkid, c.global_call_id, c.orig_leg, c.dest_leg, c.originated_at, c.connected_at, c.disconnected_at, c.duration_s,
         c.calling_number, c.original_called, c.final_called, c.last_redirect, c.orig_device, c.dest_device, c.file_name, c.received_at,
         (SELECT json_agg(json_build_object('id', r.id, 'uuid', r.uuid)) FROM recordings r WHERE r.cdr_record_id = c.id) AS recordings
       FROM cdr_records c WHERE c.integration_id = $1 ORDER BY c.id DESC LIMIT 300`, [i.id],
    );
    const { rows: [n] } = await db().query(
      `SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM recordings r WHERE r.cdr_record_id = c.id))::int AS matched
       FROM cdr_records c WHERE c.integration_id = $1`, [i.id],
    );
    res.json({ enabled: !!i.config.cdrEnabled, folder: i.config.cdrFolder || null, status: i.cdr_status, totals: n, records: rows });
  }));

  r.post('/:id/cdr/run', need(PERM), wrap(async (req, res) => {
    const i = await loadIntegration(req, id(req.params.id));
    if (i.type !== 'cisco_cucm') throw new HttpError(400, 'CDR import is for Cisco CUCM integrations');
    if (!i.config.cdrFolder) throw new HttpError(400, 'Set the CDR folder in Settings first');
    const st = await require('../services/cdr').importFolder(i, { warn() {}, info() {}, error() {} });
    res.json(st);
  }));

  // ------------------------------------------------------------ a single mapping (/api/identities)
  const loadMapping = async (req) => {
    const { rows: [m] } = await db().query(
      'SELECT m.*, t.org_unit_id AS trader_org_unit_id, t.login AS trader_login FROM trader_identities m JOIN traders t ON t.id = m.trader_id WHERE m.id = $1',
      [id(req.params.iid)],
    );
    if (!m) throw new HttpError(404, 'Mapping not found');
    const i = await loadIntegration(req, m.integration_id);
    requireUnit(req, m.trader_org_unit_id, 'identities for people in that org unit');
    return { m, i };
  };

  // every mapping a trader has had, across integrations (org.view on the trader's unit)
  idr.get('/', wrap(async (req, res) => {
    const traderId = id(req.query.traderId, 'traderId');
    const { rows: [t] } = await db().query('SELECT org_unit_id FROM traders WHERE id = $1', [traderId]);
    if (!t || !(req.access.can('org.view', t.org_unit_id) || req.access.can(PERM, t.org_unit_id))) throw new HttpError(404, 'Trader not found');
    const { rows } = await db().query(
      `SELECT m.*, i.name AS integration_name, i.type AS integration_type, i.org_unit_id AS integration_org_unit_id,
              cu.username AS created_by_name, eu.username AS ended_by_name,
              EXISTS (SELECT 1 FROM recordings r WHERE r.identity_id = m.id) AS used
       FROM trader_identities m JOIN integrations i ON i.id = m.integration_id
       LEFT JOIN users cu ON cu.id = m.created_by LEFT JOIN users eu ON eu.id = m.ended_by
       WHERE m.trader_id = $1 ORDER BY i.name, m.valid_to NULLS FIRST, m.valid_from DESC`, [traderId],
    );
    const canManagePerson = req.access.can(PERM, t.org_unit_id);
    // integrations this user may map identities from (needs the right on the integration's unit too)
    let integrations = [];
    if (canManagePerson) {
      const { rows: ints } = await db().query(
        'SELECT id, name, type, enabled FROM integrations WHERE org_unit_id = ANY($1::bigint[]) ORDER BY name', [req.access.units(PERM)],
      );
      integrations = ints;
    }
    res.json({
      identities: rows.map((m) => ({ ...m, can_manage: canManagePerson && req.access.can(PERM, m.integration_org_unit_id) })),
      canManage: canManagePerson,
      integrations,
    });
  }));

  // map an identity from the person's page: { traderId, integrationId, kind, value, validFrom? }
  idr.post('/', need(PERM), wrap(async (req, res) => {
    const b = req.body || {};
    const i = await loadIntegration(req, id(b.integrationId, 'integrationId'));
    const t = await loadTrader(req, id(b.traderId, 'traderId'));
    const row = await tx(async (c) => {
      const m = await identities.create(c, { integration: i, traderId: t.id, kind: b.kind, value: b.value, validFrom: b.validFrom, userId: req.user.id });
      await audit.record({ ...actor(req), action: 'identity.mapped', targetType: 'integration', targetId: i.id,
        details: { kind: m.kind, value: m.value, trader: t.login, validFrom: m.valid_from, calls: m.attributed } }, c);
      return m;
    });
    res.status(201).json(row);
  }));

  idr.post('/:iid/end', need(PERM), wrap(async (req, res) => {
    const { m, i } = await loadMapping(req);
    await tx(async (c) => {
      await identities.end(c, m, req.body.at, req.user.id);
      await audit.record({ ...actor(req), action: 'identity.ended', targetType: 'integration', targetId: i.id, details: { kind: m.kind, value: m.value, trader: m.trader_login, at: req.body.at || 'now' } }, c);
    });
    res.json({ ok: true });
  }));

  idr.post('/:iid/reassign', need(PERM), wrap(async (req, res) => {
    const { m, i } = await loadMapping(req);
    const t = await loadTrader(req, id(req.body.traderId, 'traderId'));
    if (t.id === m.trader_id) throw new HttpError(400, 'It already belongs to that person');
    const at = req.body.at ? new Date(req.body.at) : new Date();
    const row = await tx(async (c) => {
      await identities.end(c, m, at.toISOString(), req.user.id);
      const n = await identities.create(c, { integration: i, traderId: t.id, kind: m.kind, value: m.value, validFrom: at.toISOString(), userId: req.user.id });
      await audit.record({ ...actor(req), action: 'identity.reassigned', targetType: 'integration', targetId: i.id,
        details: { kind: m.kind, value: m.value, from: m.trader_login, to: t.login, at: at.toISOString(), calls: n.attributed } }, c);
      return n;
    });
    res.json(row);
  }));

  idr.delete('/:iid', need(PERM), wrap(async (req, res) => {
    const { m, i } = await loadMapping(req);
    const { rows: [u] } = await db().query('SELECT COUNT(*)::int AS n FROM recordings WHERE identity_id = $1', [m.id]);
    if (u.n) throw new HttpError(409, `${u.n} recordings were attributed through this mapping — end it instead of deleting`);
    await db().query('DELETE FROM trader_identities WHERE id = $1', [m.id]);
    await audit.record({ ...actor(req), action: 'identity.deleted', targetType: 'integration', targetId: i.id, details: { kind: m.kind, value: m.value, trader: m.trader_login } });
    res.json({ ok: true });
  }));

  return { integrations: r, identities: idr };
};
