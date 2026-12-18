'use strict';
/** Archive & retention, audit log, settings and dashboard. */
const express = require('express');
const { db } = require('../db');
const { need } = require('../auth');
const audit = require('../services/audit');
const org = require('../services/org');
const settings = require('../services/settings');
const store = require('../services/archive-store');
const retention = require('../services/retention');
const { wrap, HttpError, actor, optInt, id } = require('../http');
const csv = require('../services/csv');

const AUDIT_EXPORT_MAX = 200000;
const AUDIT_COLUMNS = [
  { label: 'Entry', value: (e) => e.id },
  { label: 'Time (UTC)', value: (e) => e.at },
  { label: 'User', value: (e) => e.username },
  { label: 'IP address', value: (e) => e.ip },
  { label: 'Action', value: (e) => e.action },
  { label: 'Target type', value: (e) => e.target_type },
  { label: 'Target id', value: (e) => e.target_id },
  { label: 'Details', value: (e) => e.details },
  { label: 'Hash', value: (e) => e.hash },
];

/** The audit log filters shared by the list and the CSV export. */
function auditWhere(f) {
  const params = [];
  const p = (v) => { params.push(v); return `$${params.length}`; };
  const where = ['true'];
  if (f.from) where.push(`at >= ${p(f.from)}`);
  if (f.to) where.push(`at <= ${p(f.to)}`);
  if (f.username) where.push(`username ILIKE ${p(`%${f.username}%`)}`);
  if (f.action) where.push(`action = ${p(f.action)}`);
  if (f.targetType) where.push(`target_type = ${p(f.targetType)}`);
  if (f.targetId) where.push(`target_id = ${p(String(f.targetId))}`);
  return { where: where.join(' AND '), params };
}

module.exports = function adminRoutes() {
  const r = express.Router();

  // ------------------------------------------------------------ dashboard
  r.get('/dashboard', wrap(async (req, res) => {
    const scope = req.access.units('recordings.search');
    const q = (sql, p = []) => db().query(sql, [scope, ...p]).then((x) => x.rows);
    const [[totals], perDay, [holds], [exportsRow], recent, byLine] = await Promise.all([
      q(`SELECT COUNT(*) FILTER (WHERE status = 'archived')::int AS archived,
                COUNT(*) FILTER (WHERE start_time >= date_trunc('day', now()))::int AS today,
                COUNT(*) FILTER (WHERE start_time >= now() - interval '7 days')::int AS week,
                COALESCE(SUM(duration_ms) FILTER (WHERE status = 'archived'), 0)::bigint AS duration_ms,
                COALESCE(SUM(archive_bytes) FILTER (WHERE status = 'archived'), 0)::bigint AS bytes,
                COUNT(*) FILTER (WHERE integrity_status = 'failed')::int AS integrity_failed,
                COUNT(*) FILTER (WHERE metadata_status = 'siprec_only' AND status = 'archived'
                  AND EXISTS (SELECT 1 FROM integrations w WHERE w.type = 'bt_wba' AND w.metadata_for_id = recordings.integration_id))::int AS not_enriched,
                (SELECT COUNT(*)::int FROM source_calls s JOIN integrations w ON w.id = s.integration_id
                   WHERE w.metadata_for_id IS NOT NULL AND s.recording_id IS NULL AND s.start_time > now() - interval '24 hours'
                   AND w.org_unit_id = ANY($1::bigint[])
                   AND COALESCE(s.end_time, s.start_time) < now() - interval '10 minutes') AS missed_24h,
                COUNT(*) FILTER (WHERE status = 'archived' AND retention_until < now() + interval '30 days')::int AS expiring_30d
         FROM recordings WHERE org_unit_id = ANY($1::bigint[])`),
      q(`SELECT to_char(d, 'YYYY-MM-DD') AS day, COUNT(r.id)::int AS recordings
         FROM generate_series(date_trunc('day', now()) - interval '13 days', date_trunc('day', now()), interval '1 day') d
         LEFT JOIN recordings r ON date_trunc('day', r.start_time) = d AND r.org_unit_id = ANY($1::bigint[])
         GROUP BY d ORDER BY d`),
      q("SELECT COUNT(*)::int AS active FROM legal_holds WHERE status = 'active' AND $1::bigint[] IS NOT NULL"),
      q("SELECT COUNT(*) FILTER (WHERE status IN ('pending','building'))::int AS building, COUNT(*) FILTER (WHERE status = 'ready')::int AS ready FROM exports WHERE $1::bigint[] IS NOT NULL"),
      !req.access.has('audit.view') ? Promise.resolve([])
        : q("SELECT id, at, username, action, target_type, target_id FROM audit_log WHERE $1::bigint[] IS NOT NULL ORDER BY id DESC LIMIT 12"),
      q(`SELECT COALESCE(l.type, 'unassigned') AS type, COUNT(*)::int AS n FROM recordings r LEFT JOIN lines l ON l.id = r.line_id
         WHERE r.org_unit_id = ANY($1::bigint[]) AND r.start_time >= now() - interval '30 days' GROUP BY 1 ORDER BY 2 DESC`),
    ]);
    res.json({ totals, perDay, activeHolds: holds.active, exports: exportsRow, recentActivity: recent, byLineType: byLine });
  }));

  // ------------------------------------------------------------ archive & retention
  r.get('/archive/summary', need('archive.view'), wrap(async (req, res) => {
    const [{ rows: [s] }, usage, ret, held, { rows: overrides }] = await Promise.all([
      db().query(`SELECT
          COUNT(*) FILTER (WHERE status = 'archived')::int AS archived,
          COUNT(*) FILTER (WHERE status = 'purged')::int AS purged,
          COALESCE(SUM(archive_bytes) FILTER (WHERE status = 'archived'), 0)::bigint AS bytes,
          MIN(start_time) FILTER (WHERE status = 'archived') AS oldest,
          COUNT(*) FILTER (WHERE status = 'archived' AND retention_until < now() AND NOT EXISTS (
            SELECT 1 FROM legal_hold_items i JOIN legal_holds h ON h.id = i.hold_id
            WHERE i.recording_id = recordings.id AND h.status = 'active'))::int AS past_retention,
          COUNT(*) FILTER (WHERE status = 'archived' AND retention_until BETWEEN now() AND now() + interval '30 days')::int AS due_30d,
          COUNT(*) FILTER (WHERE status = 'archived' AND retention_until BETWEEN now() AND now() + interval '90 days')::int AS due_90d,
          COUNT(*) FILTER (WHERE integrity_status = 'ok')::int AS verified_ok,
          COUNT(*) FILTER (WHERE integrity_status = 'failed')::int AS verified_failed,
          COUNT(*) FILTER (WHERE status = 'archived' AND integrity_status = 'unverified')::int AS unverified
        FROM recordings`),
      store.usage(),
      settings.get('retention'),
      retention.heldPastRetention(),
      db().query(`SELECT 'org_unit' AS kind, id, name, type AS detail, retention_days FROM org_units WHERE retention_days IS NOT NULL
                  UNION ALL SELECT 'line', id, name, type, retention_days FROM lines WHERE retention_days IS NOT NULL
                  UNION ALL SELECT 'trader', id, display_name, login, retention_days FROM traders WHERE retention_days IS NOT NULL AND left_at IS NULL ORDER BY 1, 3`),
    ]);
    res.json({ ...s, store: usage, retention: ret, heldPastRetention: held, overrides });
  }));

  r.get('/archive/due', need('archive.view'), wrap(async (req, res) => {
    const days = optInt(req.query.days, 'days', 0, 3650) || 0;
    res.json({ recordings: await retention.due(new Date(Date.now() + days * 86400000), 500) });
  }));

  r.post('/archive/purge', need('archive.manage'), wrap(async (req, res) => {
    const out = await retention.purge({ ...actor(req), limit: 1000 });
    await audit.record({ ...actor(req), action: 'retention.purge-run', details: out });
    res.json(out);
  }));

  r.post('/archive/verify', need('archive.manage'), wrap(async (req, res) => {
    const limit = optInt(req.body.limit, 'limit', 1, 5000) || 200;
    const { rows } = await db().query(
      `SELECT id, uuid, archive_key, manifest_sha256 FROM recordings WHERE status = 'archived'
       ORDER BY integrity_checked_at NULLS FIRST, id LIMIT $1`, [limit],
    );
    const failed = [];
    for (const rec of rows) {
      const { rows: streams } = await db().query('SELECT file_key, sha256 FROM recording_streams WHERE recording_id = $1', [rec.id]);
      const checks = [...streams.map((s) => store.verify(s.file_key, s.sha256)), store.verify(`${rec.archive_key}/metadata.json`, rec.manifest_sha256)];
      const ok = (await Promise.all(checks)).every((c) => c.ok);
      await db().query('UPDATE recordings SET integrity_status = $2, integrity_checked_at = now() WHERE id = $1', [rec.id, ok ? 'ok' : 'failed']);
      if (!ok) failed.push(rec.uuid);
    }
    await audit.record({ ...actor(req), action: 'archive.verified', details: { checked: rows.length, failed } });
    res.json({ checked: rows.length, failed });
  }));

  // ------------------------------------------------------------ completeness
  // WBA (or other metadata) calls with no recording = possibly missed recordings; recordings with no metadata = not enriched.
  r.get('/completeness', need('archive.view'), wrap(async (req, res) => {
    const to = req.query.to ? new Date(req.query.to) : new Date();
    const from = req.query.from ? new Date(req.query.from) : new Date(to.getTime() - 86400000);
    const { missedAfterMinutes } = await settings.get('wba');
    const grace = req.query.graceMinutes !== undefined ? Math.max(0, Number(req.query.graceMinutes) || 0) : missedAfterMinutes;
    const scope = req.access.units('recordings.search');
    const p = [from.toISOString(), to.toISOString(), grace, scope];
    const missedCond = `s.recording_id IS NULL AND COALESCE(s.end_time, s.start_time) < now() - ($3 || ' minutes')::interval`;
    const [{ rows: [calls] }, { rows: [recs] }, { rows: missed }, { rows: unverifiedSources }] = await Promise.all([
      db().query(`SELECT COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE s.recording_id IS NOT NULL)::int AS matched,
          COUNT(*) FILTER (WHERE ${missedCond})::int AS missed,
          COUNT(*) FILTER (WHERE s.recording_id IS NULL AND NOT (${missedCond}))::int AS pending
        FROM source_calls s JOIN integrations w ON w.id = s.integration_id
        WHERE w.metadata_for_id IS NOT NULL AND w.org_unit_id = ANY($4::bigint[]) AND s.start_time BETWEEN $1 AND $2`, p),
      db().query(`SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE r.metadata_status = 'siprec_only'
          AND EXISTS (SELECT 1 FROM integrations w WHERE w.type = 'bt_wba' AND w.metadata_for_id = r.integration_id))::int AS not_enriched
        FROM recordings r WHERE r.start_time BETWEEN $1 AND $2 AND r.org_unit_id = ANY($3::bigint[])`, [p[0], p[1], scope]),
      db().query(`SELECT s.id, s.call_ref, s.sip_call_id, s.login, s.turret, s.local_extension, s.remote_extension, s.direction,
          s.last_state, s.start_time, s.end_time, i.name AS integration_name, i.id AS integration_id,
          (SELECT t.display_name FROM traders t WHERE lower(t.login) = lower(s.login) LIMIT 1) AS trader_name
        FROM source_calls s JOIN integrations i ON i.id = s.integration_id
        WHERE i.metadata_for_id IS NOT NULL AND i.org_unit_id = ANY($4::bigint[]) AND s.start_time BETWEEN $1 AND $2 AND ${missedCond} ORDER BY s.start_time DESC LIMIT 500`, p),
      db().query(`SELECT r.integration_id, COALESCE(i.name, 'Unassigned source') AS integration_name, COUNT(*)::int AS recordings
        FROM recordings r LEFT JOIN integrations i ON i.id = r.integration_id
        WHERE r.start_time BETWEEN $1 AND $2 AND r.org_unit_id = ANY($3::bigint[]) AND r.status = 'archived'
          AND NOT EXISTS (SELECT 1 FROM integrations w WHERE w.metadata_for_id = r.integration_id
            AND w.type = 'bt_wba' AND w.enabled)
        GROUP BY r.integration_id, i.name ORDER BY recordings DESC`, [p[0], p[1], scope]),
    ]);
    res.json({ from, to, graceMinutes: grace, calls, recordings: recs, missed, unverifiedSources });
  }));

  // ------------------------------------------------------------ audit
  r.get('/audit', need('audit.view'), wrap(async (req, res) => {
    const f = req.query;
    const { where, params } = auditWhere(f);
    const pageSize = Math.min(Number(f.pageSize) || 100, 500);
    const page = Math.max(Number(f.page) || 1, 1);
    const [{ rows }, { rows: [{ total }] }] = await Promise.all([
      db().query(`SELECT id, at, user_id, username, ip, action, target_type, target_id, details, hash FROM audit_log
                  WHERE ${where} ORDER BY id DESC LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`, params),
      db().query(`SELECT COUNT(*)::int AS total FROM audit_log WHERE ${where}`, params),
    ]);
    res.json({ entries: rows, total, page, pageSize });
  }));

  // the filtered audit log as CSV, newest first, read in id order (keyset) so a long log is not held in memory.
  // Stops at the newest entry when the export starts; the export itself is audited before the first row is sent.
  r.get('/audit/export.csv', need('audit.view'), wrap(async (req, res) => {
    const { where, params } = auditWhere(req.query);
    const { rows: [{ head, total }] } = await db().query(
      `SELECT max(id)::bigint AS head, COUNT(*)::int AS total FROM audit_log WHERE ${where}`, params);
    const rows = Math.min(total, AUDIT_EXPORT_MAX);
    const filters = Object.fromEntries(['from', 'to', 'username', 'action', 'targetType', 'targetId']
      .filter((k) => req.query[k]).map((k) => [k, req.query[k]]));
    await audit.record({ ...actor(req), action: 'audit.exported', details: { filters, rows, matched: total, truncated: total > AUDIT_EXPORT_MAX } });
    csv.start(res, `audit-log-${csv.stamp()}.csv`, AUDIT_COLUMNS);
    let before = head === null ? 0 : head + 1;
    let sent = 0;
    while (sent < rows && before > 0) {
      const n = Math.min(5000, rows - sent);
      const { rows: list } = await db().query(
        `SELECT id, at, username, ip, action, target_type, target_id, details, hash FROM audit_log
          WHERE ${where} AND id < $${params.length + 1} ORDER BY id DESC LIMIT ${n}`, [...params, before]);
      if (!list.length) break;
      if (!(await csv.rows(res, AUDIT_COLUMNS, list))) return; // the browser went away
      sent += list.length;
      before = list[list.length - 1].id;
    }
    if (total > AUDIT_EXPORT_MAX) {
      res.write(csv.line([`Only the newest ${AUDIT_EXPORT_MAX.toLocaleString('en-GB')} of ${total.toLocaleString('en-GB')} entries are included. Narrow the dates to export the rest.`]));
    }
    res.end();
  }));

  r.get('/audit/actions', need('audit.view'), wrap(async (req, res) => {
    const { rows } = await db().query('SELECT DISTINCT action FROM audit_log ORDER BY action');
    res.json({ actions: rows.map((x) => x.action) });
  }));

  r.post('/audit/verify', need('audit.view'), wrap(async (req, res) => {
    const out = await audit.verify();
    await audit.record({ ...actor(req), action: 'audit.chain-verified', details: out });
    res.json(out);
  }));

  // ------------------------------------------------------------ evidence seals
  // signed, chained Merkle seals over the archive and the audit head (services/evidence-seal.js)
  r.get('/evidence/status', need('archive.view'), wrap(async (req, res) => {
    const seal = require('../services/evidence-seal');
    const { rows } = await db().query('SELECT seq, at, hash, payload, stored_at FROM evidence_seals ORDER BY seq DESC LIMIT 50');
    res.json({ ...(await seal.status()), publicKey: seal.key().publicPem,
      recent: rows.map((s) => ({ seq: s.seq, at: s.at, hash: s.hash, recordings: s.payload.count, auditId: s.payload.auditId, storedAt: s.stored_at })) });
  }));

  r.get('/evidence/proof/:recordingId', need('archive.view'), wrap(async (req, res) => {
    const out = await require('../services/evidence-seal').proofFor(id(req.params.recordingId));
    res.json(out);
  }));

  r.post('/evidence/verify', need('archive.manage'), wrap(async (req, res) => {
    const out = await require('../services/evidence-seal').verifyChain();
    await audit.record({ ...actor(req), action: 'evidence.chain-verified', details: out });
    res.json(out);
  }));

  r.post('/evidence/seal', need('archive.manage'), wrap(async (req, res) => {
    const seals = await require('../services/evidence-seal').runOnce(null);
    res.json({ seals, ...(await require('../services/evidence-seal').status()) });
  }));

  // ------------------------------------------------------------ settings
  // system: from the server's config file, read-only (a test system may keep recordings for as little as a day)
  r.get('/settings', need('settings.view'), wrap(async (req, res) => res.json({ ...(await settings.all()), system: { testSystem: settings.testSystem(), retentionFloorDays: settings.floorDays() } })));

  r.put('/settings/:section', need('settings.manage'), wrap(async (req, res) => {
    const out = await settings.put(req.params.section, req.body, req.user.id);
    if (out.errors) throw new HttpError(400, out.errors.join('; '), { errors: out.errors });
    const changed = Object.fromEntries(Object.keys(out.value)
      .filter((k) => JSON.stringify(out.value[k]) !== JSON.stringify(out.before[k]))
      .map((k) => [k, { from: out.before[k], to: out.value[k] }]));
    await audit.record({ ...actor(req), action: 'settings.updated', targetType: 'settings', targetId: req.params.section, details: changed });
    res.json(out.value);
  }));

  return r;
};
