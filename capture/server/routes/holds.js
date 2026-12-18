'use strict';
const express = require('express');
const { db, tx } = require('../db');
const { need } = require('../auth');
const audit = require('../services/audit');
const holds = require('../services/holds');
const { wrap, HttpError, actor, id, str } = require('../http');

function readScope(body) {
  const scope = body && body.scope;
  const err = holds.validateScope(scope);
  if (err) throw new HttpError(400, err);
  return { type: scope.type, ids: scope.ids.map(Number), from: scope.from || null, to: scope.to || null };
}

/**
 * Releasing a hold frees its recordings for purge, so the user must hold holds.manage over everything it covers:
 * the recordings already in it and, for open-ended holds, the units its scope will capture in future.
 */
async function assertCoversHold(c, req, hold) {
  const units = req.access.units('holds.manage');
  const { rows: [x] } = await c.query(
    `SELECT COUNT(*)::int AS n FROM legal_hold_items i JOIN recordings r ON r.id = i.recording_id
     WHERE i.hold_id = $1 AND NOT (r.org_unit_id = ANY($2::bigint[]))`, [hold.id, units],
  );
  let outside = x.n > 0;
  const ids = (hold.scope.ids || []).map(Number);
  const table = { org_unit: null, line: 'lines', trader: 'traders' }[hold.scope.type];
  if (hold.scope.type === 'org_unit') outside = outside || !ids.every((u) => req.access.can('holds.manage', u));
  else if (table) {
    const { rows } = await c.query(`SELECT org_unit_id FROM ${table} WHERE id = ANY($1::bigint[])`, [ids]);
    outside = outside || !rows.every((row) => req.access.can('holds.manage', row.org_unit_id));
  }
  if (outside) throw new HttpError(403, 'This hold covers recordings outside the org units where you manage legal holds');
}

module.exports = function holdRoutes() {
  const r = express.Router();

  r.get('/', need('holds.view'), wrap(async (req, res) => {
    const params = [];
    let where = 'true';
    if (req.query.status) { params.push(req.query.status); where = 'h.status = $1'; }
    const { rows } = await db().query(
      `SELECT h.*, cu.username AS created_by_name, ru.username AS released_by_name,
         (SELECT COUNT(*)::int FROM legal_hold_items i WHERE i.hold_id = h.id) AS items
       FROM legal_holds h JOIN users cu ON cu.id = h.created_by LEFT JOIN users ru ON ru.id = h.released_by
       WHERE ${where} ORDER BY h.status, h.created_at DESC`, params,
    );
    res.json({ holds: rows });
  }));

  r.get('/:id', need('holds.view'), wrap(async (req, res) => {
    const holdId = id(req.params.id);
    const { rows: [h] } = await db().query(
      `SELECT h.*, cu.username AS created_by_name, ru.username AS released_by_name FROM legal_holds h
       JOIN users cu ON cu.id = h.created_by LEFT JOIN users ru ON ru.id = h.released_by WHERE h.id = $1`, [holdId],
    );
    if (!h) throw new HttpError(404, 'Hold not found');
    const scope = req.access.units('recordings.search');
    const page = Math.max(Number(req.query.page) || 1, 1);
    const { rows: items } = await db().query(
      `SELECT r.id, r.uuid, r.start_time, r.duration_ms, r.status, r.counterparty, r.retention_until,
              l.name AS line_name, t.display_name AS trader_name, i.added_at, COUNT(*) OVER()::int AS total
       FROM legal_hold_items i JOIN recordings r ON r.id = i.recording_id
       LEFT JOIN lines l ON l.id = r.line_id LEFT JOIN traders t ON t.id = r.trader_id
       WHERE i.hold_id = $1 AND r.org_unit_id = ANY($2::bigint[])
       ORDER BY r.start_time DESC LIMIT 100 OFFSET $3`, [holdId, scope, (page - 1) * 100],
    );
    res.json({ hold: h, items, total: items[0] ? items[0].total : 0, page });
  }));

  r.post('/preview', need('holds.manage'), wrap(async (req, res) => {
    res.json(await holds.preview(readScope(req.body), req.access.units('holds.manage')));
  }));

  r.post('/', need('holds.manage'), wrap(async (req, res) => {
    const b = req.body || {};
    const name = str(b.name, 'name', { required: true, max: 200 });
    const reason = str(b.reason, 'reason', { required: true, max: 2000 });
    const caseRef = str(b.caseRef, 'caseRef', { max: 100 });
    const scope = readScope(b);
    const allowed = req.access.units('holds.manage');
    const out = await tx(async (c) => {
      const { rows: [h] } = await c.query(
        'INSERT INTO legal_holds (name, case_ref, reason, scope, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id',
        [name, caseRef, reason, scope, req.user.id],
      );
      const added = await holds.materialise(c, h.id, scope, allowed);
      await audit.record({ ...actor(req), action: 'hold.created', targetType: 'legal_hold', targetId: h.id, details: { name, caseRef, reason, scope, recordings: added } }, c);
      return { id: h.id, recordings: added };
    });
    res.status(201).json(out);
  }));

  r.post('/:id/items', need('holds.manage'), wrap(async (req, res) => {
    const holdId = id(req.params.id);
    const ids = (req.body.recordingIds || []).map(Number).filter(Number.isInteger);
    if (!ids.length) throw new HttpError(400, 'recordingIds required');
    const { rows: [h] } = await db().query('SELECT status FROM legal_holds WHERE id = $1', [holdId]);
    if (!h) throw new HttpError(404, 'Hold not found');
    if (h.status !== 'active') throw new HttpError(409, 'Hold has been released');
    const added = await tx(async (c) => {
      const n = await holds.materialise(c, holdId, { type: 'recordings', ids }, req.access.units('holds.manage'));
      await audit.record({ ...actor(req), action: 'hold.recordings-added', targetType: 'legal_hold', targetId: holdId, details: { recordingIds: ids, added: n } }, c);
      return n;
    });
    res.json({ added });
  }));

  r.post('/:id/release', need('holds.manage'), wrap(async (req, res) => {
    const holdId = id(req.params.id);
    const reason = str(req.body.reason, 'reason', { required: true, max: 2000 });
    await tx(async (c) => {
      const { rows: [hold] } = await c.query("SELECT id, name, scope FROM legal_holds WHERE id = $1 AND status = 'active' FOR UPDATE", [holdId]);
      if (!hold) throw new HttpError(409, 'Hold not found or already released');
      await assertCoversHold(c, req, hold);
      await c.query(
        `UPDATE legal_holds SET status = 'released', released_by = $2, released_at = now(), release_reason = $3 WHERE id = $1`,
        [holdId, req.user.id, reason],
      );
      await audit.record({ ...actor(req), action: 'hold.released', targetType: 'legal_hold', targetId: holdId, details: { name: hold.name, reason } }, c);
    });
    res.json({ ok: true });
  }));

  return r;
};
