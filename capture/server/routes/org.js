'use strict';
/** Organisation units, traders and lines. */
const express = require('express');
const { db, tx } = require('../db');
const { need } = require('../auth');
const audit = require('../services/audit');
const org = require('../services/org');
const settings = require('../services/settings');
const identities = require('../services/identities');
const { wrap, HttpError, actor, id, str, optInt } = require('../http');

const LINE_TYPES = ['hoot', 'ard', 'mrd', 'dial'];

async function checkRetention(days) {
  if (days == null) return;
  const { minimumDays } = await settings.get('retention');
  if (days < minimumDays) throw new HttpError(400, `Retention cannot be below the ${minimumDays}-day minimum`);
}

/** Throws unless the user holds `perm` for the org unit (grants cover everything below them). */
function requireUnit(req, perm, orgUnitId) {
  if (!req.access.can(perm, orgUnitId)) {
    throw new HttpError(req.access.visibleUnits().includes(Number(orgUnitId)) ? 403 : 404,
      req.access.visibleUnits().includes(Number(orgUnitId)) ? 'You do not have permission to change this org unit' : 'Org unit not found');
  }
}

/** An IANA time zone (Europe/London, America/New_York, UTC), or null. */
function readZone(v) {
  if (v === undefined || v === null || v === '') return null;
  const z = String(v).trim();
  try { new Intl.DateTimeFormat('en', { timeZone: z }); } catch { throw new HttpError(400, `"${z}" is not a time zone — use a name such as Europe/London or America/New_York`); }
  return z;
}
/** An archive folder name: lower case letters, digits, dot, dash, underscore (from the name when not given). */
function readFolder(v, fromName) {
  const raw = v === undefined || v === null || v === '' ? fromName : String(v).trim();
  if (!raw) return null;
  const f = org.folderName(raw, '');
  if (!/^[a-z0-9][a-z0-9._-]{0,62}$/.test(f)) throw new HttpError(400, 'Archive folder: use letters, digits, dot, dash or underscore');
  return f;
}
const folderTaken = (err) => {
  if (err.code === '23505' && /archive_folder/.test(err.constraint || err.message)) throw new HttpError(409, 'Another site already uses that archive folder');
  throw err;
};

module.exports = function orgRoutes() {
  const r = express.Router();

  // ------------------------------------------------------------ org units
  // any signed-in user: the units they can see through any grant (used by filters and pickers too)
  r.get('/units', wrap(async (req, res) => {
    const scope = req.access.visibleUnits();
    const [{ rows: units }, ret] = await Promise.all([
      db().query(`SELECT o.*,
          (SELECT COUNT(*)::int FROM traders t WHERE t.org_unit_id = o.id AND t.active) AS traders,
          (SELECT COUNT(*)::int FROM lines l WHERE l.org_unit_id = o.id) AS lines,
          (SELECT COUNT(*)::int FROM users u WHERE u.org_unit_id = o.id AND u.active) AS users,
          (SELECT COUNT(*)::int FROM recordings r WHERE r.org_unit_id = o.id AND r.status = 'archived') AS recordings
        FROM org_units o ORDER BY o.name`),
      settings.get('retention'),
    ]);
    const byId = new Map(units.map((u) => [u.id, u]));
    const effective = (u) => {
      for (let n = u; n; n = byId.get(n.parent_id)) {
        if (n.retention_days) return { days: Math.max(n.retention_days, ret.minimumDays), source: n.id === u.id ? 'this unit' : `${n.type} "${n.name}"` };
      }
      return { days: ret.defaultDays, source: 'global default' };
    };
    const visible = units.filter((u) => scope.includes(u.id));
    const ids = new Set(visible.map((u) => u.id));
    const roots = visible.filter((u) => !ids.has(u.parent_id)).map((u) => u.id);
    res.json({
      units: visible.map((u) => {
        const e = effective(u);
        return { ...u, effective_retention_days: e.days, retention_source: e.source, can_manage: req.access.can('org.manage', u.id) };
      }),
      roots,
      rootId: roots[0] ?? null,
      types: org.TYPES,
    });
  }));

  r.post('/units', need('org.manage'), wrap(async (req, res) => {
    const parentId = id(req.body.parentId, 'parentId');
    requireUnit(req, 'org.manage', parentId);
    const type = req.body.type;
    if (!org.TYPES.includes(type) || type === 'firm') throw new HttpError(400, `type must be one of ${org.TYPES.slice(1).join(', ')}`);
    const name = str(req.body.name, 'name', { required: true, max: 120 });
    const retentionDays = optInt(req.body.retentionDays, 'retentionDays');
    await checkRetention(retentionDays);
    const timeZone = readZone(req.body.timeZone);
    const folder = readFolder(req.body.archiveFolder, type === 'site' ? name : null);
    const { rows: [u] } = await db().query(
      'INSERT INTO org_units (parent_id, type, name, description, retention_days, time_zone, archive_folder) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *',
      [parentId, type, name, str(req.body.description, 'description', { max: 1000 }), retentionDays, timeZone, folder],
    ).catch(folderTaken);
    await audit.record({ ...actor(req), action: 'org.unit-created', targetType: 'org_unit', targetId: u.id, details: { name, type, parentId, retentionDays } });
    res.status(201).json(u);
  }));

  r.patch('/units/:id', need('org.manage'), wrap(async (req, res) => {
    const unitId = id(req.params.id);
    requireUnit(req, 'org.manage', unitId);
    const { rows: [before] } = await db().query('SELECT * FROM org_units WHERE id = $1', [unitId]);
    const b = req.body || {};
    const next = { ...before };
    if ('name' in b) next.name = str(b.name, 'name', { required: true, max: 120 });
    if ('description' in b) next.description = str(b.description, 'description', { max: 1000 });
    if ('type' in b) {
      if (!org.TYPES.includes(b.type)) throw new HttpError(400, 'invalid type');
      if ((b.type === 'firm') !== (before.parent_id === null)) throw new HttpError(400, 'Only the top of the tree can be the firm');
      next.type = b.type;
    }
    if ('retentionDays' in b) { next.retention_days = optInt(b.retentionDays, 'retentionDays'); await checkRetention(next.retention_days); }
    if ('timeZone' in b) next.time_zone = readZone(b.timeZone);
    if ('archiveFolder' in b) next.archive_folder = readFolder(b.archiveFolder, null);
    if ('parentId' in b && Number(b.parentId) !== before.parent_id) {
      if (before.parent_id === null) throw new HttpError(400, 'The firm cannot be moved');
      const parentId = id(b.parentId, 'parentId');
      requireUnit(req, 'org.manage', parentId);
      if ((await org.subtreeIds(unitId)).includes(parentId)) throw new HttpError(400, 'Cannot move a unit underneath itself');
      next.parent_id = parentId;
    }
    const { rows: [u] } = await db().query(
      `UPDATE org_units SET name=$2, description=$3, type=$4, retention_days=$5, parent_id=$6, time_zone=$7, archive_folder=$8, updated_at=now() WHERE id=$1 RETURNING *`,
      [unitId, next.name, next.description, next.type, next.retention_days, next.parent_id, next.time_zone, next.archive_folder],
    ).catch(folderTaken);
    const changed = Object.fromEntries(['name', 'description', 'type', 'retention_days', 'parent_id', 'time_zone', 'archive_folder']
      .filter((k) => before[k] !== u[k]).map((k) => [k, { from: before[k], to: u[k] }]));
    await audit.record({ ...actor(req), action: 'org.unit-updated', targetType: 'org_unit', targetId: unitId, details: changed });
    res.json(u);
  }));

  r.delete('/units/:id', need('org.manage'), wrap(async (req, res) => {
    const unitId = id(req.params.id);
    requireUnit(req, 'org.manage', unitId);
    const { rows: [c] } = await db().query(`SELECT
        (SELECT parent_id FROM org_units WHERE id = $1) AS parent_id,
        (SELECT COUNT(*)::int FROM org_units WHERE parent_id = $1) AS children,
        (SELECT COUNT(*)::int FROM traders WHERE org_unit_id = $1) AS traders,
        (SELECT COUNT(*)::int FROM lines WHERE org_unit_id = $1) AS lines,
        (SELECT COUNT(*)::int FROM users WHERE org_unit_id = $1) AS users,
        (SELECT COUNT(*)::int FROM recordings WHERE org_unit_id = $1) AS recordings`, [unitId]);
    if (c.parent_id === null) throw new HttpError(400, 'The firm cannot be deleted');
    const blockers = ['children', 'traders', 'lines', 'users', 'recordings'].filter((k) => c[k] > 0).map((k) => `${c[k]} ${k}`);
    if (blockers.length) throw new HttpError(409, `Move or remove first: ${blockers.join(', ')}`);
    const { rows: [u] } = await db().query('DELETE FROM org_units WHERE id = $1 RETURNING name, type', [unitId]);
    await audit.record({ ...actor(req), action: 'org.unit-deleted', targetType: 'org_unit', targetId: unitId, details: u });
    res.json({ ok: true });
  }));

  r.get('/units/:id/retention', wrap(async (req, res) => {
    const unitId = id(req.params.id);
    if (!req.access.visibleUnits().includes(unitId)) throw new HttpError(404, 'Org unit not found');
    res.json(await org.effectiveRetention({ orgUnitId: unitId }));
  }));

  // ------------------------------------------------------------ traders & lines (same shape)
  const checkSite = async (siteId) => {
    const { rows: [s] } = await db().query('SELECT type FROM org_units WHERE id = $1', [siteId]);
    if (!s || s.type !== 'site') throw new HttpError(400, 'The site must be an org unit of type site');
  };

  const entity = (table, fields, label) => {
    r.get(`/${table}`, wrap(async (req, res) => {
      const scope = req.access.visibleUnits();
      let ids = scope;
      if (req.query.orgUnitId) ids = (await org.subtreeIds(id(req.query.orgUnitId, 'orgUnitId'))).filter((x) => scope.includes(x));
      const params = [ids];
      let where = 'x.org_unit_id = ANY($1::bigint[])';
      if (req.query.q) { params.push(`%${req.query.q}%`); where += ` AND (${fields.search.map((f) => `x.${f} ILIKE $2`).join(' OR ')})`; }
      const { rows } = await db().query(
        `SELECT x.*, o.name AS org_unit_name,
           (SELECT COUNT(*)::int FROM recordings r WHERE r.${table === 'traders' ? 'trader_id' : 'line_id'} = x.id) AS recordings
         FROM ${table} x JOIN org_units o ON o.id = x.org_unit_id WHERE ${where} ORDER BY ${fields.order}`, params,
      );
      res.json({ [table]: rows });
    }));

    const read = (b, partial) => {
      const out = {};
      for (const [k, spec] of Object.entries(fields.columns)) {
        const key = spec.body || k;
        if (partial && !(key in b)) continue;
        if (spec.type === 'int') out[k] = optInt(b[key], key);
        else if (spec.type === 'bool') out[k] = b[key] === undefined ? true : !!b[key];
        else if (spec.type === 'enum') {
          if (!spec.values.includes(b[key])) throw new HttpError(400, `${key} must be one of ${spec.values.join(', ')}`);
          out[k] = b[key];
        } else out[k] = str(b[key], key, { required: !!spec.required, max: spec.max || 200 });
      }
      return out;
    };

    r.get(`/${table}/:id`, wrap(async (req, res) => {
      const { rows: [row] } = await db().query(
        `SELECT x.*, o.name AS org_unit_name,
           ${table === 'traders' ? '(SELECT username FROM users WHERE id = x.retired_by) AS retired_by_name,' : ''}
           (SELECT COUNT(*)::int FROM recordings r WHERE r.${table === 'traders' ? 'trader_id' : 'line_id'} = x.id) AS recordings,
           (SELECT MAX(r.start_time) FROM recordings r WHERE r.${table === 'traders' ? 'trader_id' : 'line_id'} = x.id) AS last_recording
         FROM ${table} x JOIN org_units o ON o.id = x.org_unit_id WHERE x.id = $1`, [id(req.params.id)],
      );
      if (!row || !req.access.visibleUnits().includes(row.org_unit_id)) throw new HttpError(404, `${label} not found`);
      const path = await org.ancestors(row.org_unit_id);
      // where this person's calls are filed: site (time zone, archive folder) and retention, as worked out for a new call
      const extra = table === 'traders' ? {
        site: await org.siteOf({ orgUnitId: row.org_unit_id, traderId: row.id }),
        effective_retention: await org.effectiveRetention({ orgUnitId: row.org_unit_id, traderId: row.id }),
        archive_folder: null,
      } : {};
      if (table === 'traders') extra.archive_folder = `${extra.site ? extra.site.folder : 'no-site'}/${org.folderName(row.login, 'person')}/YYYY/MM/DD/`;
      res.json({ ...row, ...extra, org_path: path.map((a) => a.name).reverse(), can_manage: req.access.can('org.manage', row.org_unit_id) });
    }));

    r.post(`/${table}`, need('org.manage'), wrap(async (req, res) => {
      const orgUnitId = id(req.body.orgUnitId, 'orgUnitId');
      requireUnit(req, 'org.manage', orgUnitId);
      const v = read(req.body, false);
      if (v.retention_days !== undefined) await checkRetention(v.retention_days);
      if (v.site_unit_id) await checkSite(v.site_unit_id);
      const cols = ['org_unit_id', ...Object.keys(v)];
      const { rows: [row] } = await db().query(
        `INSERT INTO ${table} (${cols.join(',')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(',')}) RETURNING *`,
        [orgUnitId, ...Object.values(v)],
      );
      await audit.record({ ...actor(req), action: `org.${label}-created`, targetType: label, targetId: row.id, details: { orgUnitId, ...v } });
      res.status(201).json(row);
    }));

    r.patch(`/${table}/:id`, need('org.manage'), wrap(async (req, res) => {
      const rowId = id(req.params.id);
      const { rows: [before] } = await db().query(`SELECT * FROM ${table} WHERE id = $1`, [rowId]);
      if (!before) throw new HttpError(404, `${label} not found`);
      requireUnit(req, 'org.manage', before.org_unit_id);
      const v = read(req.body || {}, true);
      if ('orgUnitId' in req.body) { v.org_unit_id = id(req.body.orgUnitId, 'orgUnitId'); requireUnit(req, 'org.manage', v.org_unit_id); }
      if ('retention_days' in v) await checkRetention(v.retention_days);
      if (v.site_unit_id) await checkSite(v.site_unit_id);
      if (!Object.keys(v).length) return res.json(before);
      const sets = Object.keys(v).map((k, i) => `${k} = $${i + 2}`).join(', ');
      const { rows: [row] } = await db().query(`UPDATE ${table} SET ${sets}, updated_at = now() WHERE id = $1 RETURNING *`, [rowId, ...Object.values(v)]);
      const changed = Object.fromEntries(Object.keys(v).filter((k) => before[k] !== row[k]).map((k) => [k, { from: before[k], to: row[k] }]));
      await audit.record({ ...actor(req), action: `org.${label}-updated`, targetType: label, targetId: rowId, details: changed });
      res.json(row);
    }));

    r.delete(`/${table}/:id`, need('org.manage'), wrap(async (req, res) => {
      const rowId = id(req.params.id);
      const { rows: [row] } = await db().query(
        `SELECT x.*, (SELECT COUNT(*)::int FROM recordings r WHERE r.${table === 'traders' ? 'trader_id' : 'line_id'} = x.id) AS n
         FROM ${table} x WHERE x.id = $1`, [rowId],
      );
      if (!row) throw new HttpError(404, `${label} not found`);
      requireUnit(req, 'org.manage', row.org_unit_id);
      if (row.n > 0) throw new HttpError(409, `This ${label} has ${row.n} recordings — disable it instead of deleting`);
      await db().query(`DELETE FROM ${table} WHERE id = $1`, [rowId]);
      await audit.record({ ...actor(req), action: `org.${label}-deleted`, targetType: label, targetId: rowId, details: { name: row.display_name || row.name } });
      res.json({ ok: true });
    }));
  };

  entity('traders', {
    order: 'x.display_name',
    search: ['display_name', 'login', 'turret', 'extension'],
    columns: {
      login: { required: true, max: 100 },
      display_name: { body: 'displayName', required: true, max: 120 },
      turret: { max: 60 },
      extension: { max: 40 },
      // their own site (time zone, archive folder) when it is not the one above them, and their own retention
      site_unit_id: { body: 'siteUnitId', type: 'int' },
      retention_days: { body: 'retentionDays', type: 'int' },
      // active is not edited directly: use the leaver / reinstate actions below
    },
  }, 'trader');

  // ------------------------------------------------------------ leavers
  const loadPerson = async (req) => {
    const { rows: [t] } = await db().query('SELECT * FROM traders WHERE id = $1', [id(req.params.id)]);
    if (!t || !req.access.visibleUnits().includes(t.org_unit_id)) throw new HttpError(404, 'Trader not found');
    requireUnit(req, 'org.manage', t.org_unit_id);
    return t;
  };

  /**
   * Records that a person has left: retires them and ends every current identity (extension, login, device …) at
   * the leaving date. With successorId, each of those identities is handed over to that person from the same moment,
   * so calls on the extension are filed under the successor from then on and the leaver's earlier calls stay theirs.
   */
  r.post('/traders/:id/retire', need('org.manage'), wrap(async (req, res) => {
    const t = await loadPerson(req);
    if (t.left_at) throw new HttpError(409, `${t.display_name} is already recorded as having left`);
    const leftAt = req.body.leftAt ? new Date(req.body.leftAt) : new Date();
    if (Number.isNaN(leftAt.getTime())) throw new HttpError(400, 'leftAt must be a date');
    if (leftAt > new Date(Date.now() + 60000)) throw new HttpError(400, 'The leaving date cannot be in the future — record it on or after the day they leave');
    const reason = str(req.body.reason, 'reason', { max: 500 });
    let successor = null;
    if (req.body.successorId !== undefined && req.body.successorId !== null && req.body.successorId !== '') {
      const { rows: [s] } = await db().query('SELECT * FROM traders WHERE id = $1', [id(req.body.successorId, 'successorId')]);
      if (!s || !req.access.visibleUnits().includes(s.org_unit_id)) throw new HttpError(404, 'Successor not found');
      requireUnit(req, 'org.manage', s.org_unit_id);
      if (s.id === t.id) throw new HttpError(400, 'A leaver cannot be their own successor');
      if (s.left_at || !s.active) throw new HttpError(409, `${s.display_name} has left — choose someone current`);
      successor = s;
    }
    const out = await tx(async (c) => {
      await c.query('UPDATE traders SET active = false, left_at = $2, left_reason = $3, retired_by = $4, updated_at = now() WHERE id = $1',
        [t.id, leftAt.toISOString(), reason, req.user.id]);
      // end identities at the leaving date (or just after they started, if mapped after that date)
      const { rows: ended } = await c.query(
        `UPDATE trader_identities SET valid_to = GREATEST($2::timestamptz, valid_from + interval '1 second'), ended_by = $3
         WHERE trader_id = $1 AND valid_to IS NULL
         RETURNING id, integration_id, kind, value, valid_to`, [t.id, leftAt.toISOString(), req.user.id],
      );
      // hand over: the successor holds each identity from the moment the leaver's ended
      const handedOver = [];
      if (successor) {
        for (const e of ended) {
          const { rows: [integration] } = await c.query('SELECT * FROM integrations WHERE id = $1', [e.integration_id]);
          await identities.create(c, { integration, traderId: successor.id, kind: e.kind, value: e.value, validFrom: new Date(e.valid_to).toISOString(), userId: req.user.id });
          handedOver.push({ integrationId: Number(e.integration_id), kind: e.kind, value: e.value });
        }
        // profile fields: filled in for the successor only where they have none of their own
        await c.query(`UPDATE traders SET extension = COALESCE(NULLIF(extension, ''), $2), turret = COALESCE(NULLIF(turret, ''), $3), updated_at = now() WHERE id = $1`,
          [successor.id, t.extension || null, t.turret || null]);
      }
      const { rows: [n] } = await c.query("SELECT COUNT(*)::int AS n FROM recordings WHERE trader_id = $1 AND status = 'archived'", [t.id]);
      await audit.record({ ...actor(req), action: 'org.trader-left', targetType: 'trader', targetId: t.id,
        details: { name: t.display_name, login: t.login, leftAt: leftAt.toISOString(), reason,
          identitiesEnded: ended.map((e) => ({ integrationId: Number(e.integration_id), kind: e.kind, value: e.value })), recordingsRetained: n.n,
          ...(successor ? { successor: { id: successor.id, name: successor.display_name, login: successor.login }, handedOver } : {}) } }, c);
      if (successor) {
        await audit.record({ ...actor(req), action: 'org.identities-handed-over', targetType: 'trader', targetId: successor.id,
          details: { from: { id: t.id, name: t.display_name, login: t.login }, to: { name: successor.display_name, login: successor.login }, at: leftAt.toISOString(), identities: handedOver } }, c);
      }
      return { identitiesEnded: ended.length, recordingsRetained: n.n, handedOver: handedOver.length, successor: successor ? successor.display_name : null };
    });
    res.json(out);
  }));

  /** Undoes a leaver record (e.g. recorded by mistake). Ended identities are not revived — someone else may hold them now. */
  r.post('/traders/:id/reinstate', need('org.manage'), wrap(async (req, res) => {
    const t = await loadPerson(req);
    if (!t.left_at) throw new HttpError(409, `${t.display_name} has not left`);
    await db().query('UPDATE traders SET active = true, left_at = NULL, left_reason = NULL, retired_by = NULL, updated_at = now() WHERE id = $1', [t.id]);
    await audit.record({ ...actor(req), action: 'org.trader-reinstated', targetType: 'trader', targetId: t.id,
      details: { name: t.display_name, login: t.login, previouslyLeftAt: t.left_at, reason: str(req.body.reason, 'reason', { max: 500 }) } });
    res.json({ ok: true });
  }));

  entity('lines', {
    order: 'x.name',
    search: ['name', 'local_extension', 'remote_extension', 'counterparty', 'turret'],
    columns: {
      name: { required: true, max: 120 },
      type: { type: 'enum', values: LINE_TYPES },
      local_extension: { body: 'localExtension', max: 40 },
      remote_extension: { body: 'remoteExtension', max: 40 },
      turret: { max: 60 },
      counterparty: { max: 120 },
      description: { max: 1000 },
      retention_days: { body: 'retentionDays', type: 'int' },
      enabled: { type: 'bool' },
    },
  }, 'line');

  return r;
};
