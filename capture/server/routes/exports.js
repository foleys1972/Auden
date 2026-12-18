'use strict';
/**
 * Evidence exports. With settings.export.requireApproval on, an export is built immediately
 * (the password is never stored, so it can't be built later) but cannot be downloaded until a
 * different user holding exports.approve for every recording's org unit approves it.
 * Only the requester can download.
 */
const fs = require('fs');
const path = require('path');
const express = require('express');
const { db } = require('../db');
const audit = require('../services/audit');
const settings = require('../services/settings');
const exportsSvc = require('../services/exports');
const paths = require('../paths');
const { wrap, HttpError, actor, id, str } = require('../http');

const anyOf = (...perms) => (req, res, next) => (perms.some((p) => req.access.has(p))
  ? next() : res.status(403).json({ error: 'You do not have permission to do this' }));

module.exports = function exportRoutes(log) {
  const r = express.Router();

  const decorate = (req, e) => {
    const approveUnits = new Set(req.access.units('exports.approve'));
    const usable = e.approval_status === 'not_required' || e.approval_status === 'approved';
    e.org_units = (e.org_units || []).map(Number); // pg returns BIGINT[] elements as strings
    return {
      ...e,
      can_approve: e.approval_status === 'pending' && e.requested_by !== req.user.id && e.org_units.every((u) => approveUnits.has(u)),
      can_download: e.requested_by === req.user.id && e.status === 'ready' && usable && new Date(e.expires_at) > new Date(),
      can_delete: e.requested_by === req.user.id && ['ready', 'failed'].includes(e.status),
    };
  };

  const SELECT = `SELECT e.id, e.uuid, e.reason, e.status, cardinality(e.recording_ids) AS recordings, e.include_transcripts,
      e.encrypted, e.size_bytes, e.sha256, e.error, e.created_at, e.completed_at, e.expires_at, e.download_count,
      e.last_downloaded_at, e.requested_by, u.username AS requested_by_name, e.approval_status, e.decided_at,
      e.decision_note, d.username AS decided_by_name,
      ARRAY(SELECT DISTINCT r.org_unit_id FROM recordings r WHERE r.id = ANY(e.recording_ids)) AS org_units
    FROM exports e JOIN users u ON u.id = e.requested_by LEFT JOIN users d ON d.id = e.decided_by`;

  r.get('/', anyOf('exports.view', 'exports.create', 'exports.approve'), wrap(async (req, res) => {
    const { rows } = await db().query(`${SELECT} ORDER BY e.created_at DESC LIMIT 500`);
    const seeAll = req.access.has('exports.view');
    const list = rows.map((e) => decorate(req, e)).filter((e) => seeAll || e.requested_by === req.user.id || e.can_approve);
    res.json({ exports: list, settings: await settings.get('export') });
  }));

  r.post('/', anyOf('exports.create'), wrap(async (req, res) => {
    const b = req.body || {};
    const cfg = await settings.get('export');
    const reason = str(b.reason, 'reason', { required: true, max: 2000 });
    let ids = [...new Set((b.recordingIds || []).map(Number).filter(Number.isInteger))];
    if (!ids.length) throw new HttpError(400, 'Select at least one recording');
    // a call moved between loggers is exported whole: every part of each selected call comes with it
    const { rows: more } = await db().query(
      `SELECT DISTINCT x.id FROM recordings r JOIN recordings x ON x.call_group = r.call_group
       WHERE r.id = ANY($1::bigint[]) AND r.call_group IS NOT NULL AND x.id <> ALL($1::bigint[])`, [ids],
    );
    ids = [...ids, ...more.map((x) => Number(x.id))];
    if (ids.length > cfg.maxRecordings) throw new HttpError(400, `At most ${cfg.maxRecordings} recordings per export`);
    const password = typeof b.password === 'string' ? b.password : '';
    const encrypted = cfg.requirePassword || password.length > 0;
    if (encrypted && password.length < cfg.minPasswordLength) throw new HttpError(400, `Export password must be at least ${cfg.minPasswordLength} characters`);
    const { rows } = await db().query(
      'SELECT id, status, org_unit_id FROM recordings WHERE id = ANY($1::bigint[]) AND org_unit_id = ANY($2::bigint[])',
      [ids, req.access.units('recordings.search')],
    );
    if (rows.length !== ids.length) throw new HttpError(more.length ? 403 : 404, more.length ? 'Part of a selected call is filed where you cannot see it, so the whole call cannot be exported' : 'Some recordings were not found');
    const denied = rows.filter((x) => !req.access.can('exports.create', x.org_unit_id));
    if (denied.length) throw new HttpError(403, `You may not export ${denied.length} of the selected recordings (outside your export rights)`);
    const gone = rows.filter((x) => x.status !== 'archived');
    if (gone.length) throw new HttpError(409, `${gone.length} selected recordings have been purged and cannot be exported`);
    const approval = cfg.requireApproval ? 'pending' : 'not_required';
    const { rows: [e] } = await db().query(
      `INSERT INTO exports (requested_by, reason, recording_ids, include_transcripts, encrypted, approval_status)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, uuid`, [req.user.id, reason, ids, b.includeTranscripts !== false, encrypted, approval],
    );
    await audit.record({ ...actor(req), action: 'export.requested', targetType: 'export', targetId: e.uuid, details: { reason, recordingIds: ids, encrypted, approval } });
    setImmediate(() => exportsSvc.build(e.id, password).catch((err) => log.error({ err }, 'export build crashed')));
    res.status(202).json({ id: e.id, uuid: e.uuid, approval });
  }));

  const loadOne = async (req) => {
    const { rows: [e] } = await db().query(`${SELECT} WHERE e.id = $1`, [id(req.params.id)]);
    if (!e) throw new HttpError(404, 'Export not found');
    return decorate(req, e);
  };

  const decide = (approve) => wrap(async (req, res) => {
    const e = await loadOne(req);
    if (!e.can_approve) {
      throw new HttpError(e.requested_by === req.user.id ? 403 : 409,
        e.requested_by === req.user.id ? 'You cannot approve your own export' : 'This export is not awaiting your approval');
    }
    const note = str(req.body.note, 'note', { required: !approve, max: 2000 });
    await db().query(
      "UPDATE exports SET approval_status = $2, decided_by = $3, decided_at = now(), decision_note = $4 WHERE id = $1 AND approval_status = 'pending'",
      [e.id, approve ? 'approved' : 'rejected', req.user.id, note],
    );
    if (!approve && e.status === 'ready') fs.rmSync(path.join(paths.exportsDir(), `${e.uuid}.zip`), { force: true });
    await audit.record({ ...actor(req), action: approve ? 'export.approved' : 'export.rejected', targetType: 'export', targetId: e.uuid, details: { note, requestedBy: e.requested_by_name } });
    res.json({ ok: true });
  });
  r.post('/:id/approve', anyOf('exports.approve'), decide(true));
  r.post('/:id/reject', anyOf('exports.approve'), decide(false));

  r.get('/:id/download', anyOf('exports.create'), wrap(async (req, res) => {
    const e = await loadOne(req);
    if (e.requested_by !== req.user.id) throw new HttpError(403, 'Only the person who requested an export can download it');
    if (e.approval_status === 'pending') throw new HttpError(409, 'Export is awaiting approval');
    if (e.approval_status === 'rejected') throw new HttpError(409, 'Export was rejected');
    if (e.status !== 'ready') throw new HttpError(409, `Export is ${e.status}`);
    if (new Date(e.expires_at) < new Date()) throw new HttpError(410, 'Export has expired');
    const file = path.join(paths.exportsDir(), `${e.uuid}.zip`);
    if (!fs.existsSync(file)) throw new HttpError(410, 'Export file is no longer available');
    await db().query('UPDATE exports SET download_count = download_count + 1, last_downloaded_at = now() WHERE id = $1', [e.id]);
    await audit.record({ ...actor(req), action: 'export.downloaded', targetType: 'export', targetId: e.uuid, details: { sha256: e.sha256 } });
    res.download(file, `recordings-export-${e.uuid.slice(0, 8)}.zip`);
  }));

  r.delete('/:id', anyOf('exports.create'), wrap(async (req, res) => {
    const e = await loadOne(req);
    if (e.requested_by !== req.user.id) throw new HttpError(403, 'Only the requester can delete an export');
    fs.rmSync(path.join(paths.exportsDir(), `${e.uuid}.zip`), { force: true });
    await db().query("UPDATE exports SET status = 'expired', expires_at = LEAST(COALESCE(expires_at, now()), now()) WHERE id = $1", [e.id]);
    await audit.record({ ...actor(req), action: 'export.deleted', targetType: 'export', targetId: e.uuid });
    res.json({ ok: true });
  }));

  return r;
};
