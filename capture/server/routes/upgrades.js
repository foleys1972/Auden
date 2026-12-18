'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const multer = require('multer');
const { db, tx } = require('../db');
const { need } = require('../auth');
const audit = require('../services/audit');
const topology = require('../services/topology');
const upgradeSafety = require('../services/upgrade-safety');
const paths = require('../paths');
const { wrap, HttpError, actor, id, str } = require('../http');

const PERM = 'integrations.manage';
const MAX_PACKAGE_BYTES = 512 * 1024 * 1024;
const VERSION_RE = /^\d+\.\d+\.\d+(?:\.\d+)?$/;
const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, paths.upgradesDir()),
    filename: (_req, _file, cb) => cb(null, `${crypto.randomUUID()}.upload`),
  }),
  limits: { fileSize: MAX_PACKAGE_BYTES, files: 1 },
  fileFilter: (_req, file, cb) => cb(/\.zip$/i.test(file.originalname) ? null : new HttpError(400, 'Upload a .zip release package'), /\.zip$/i.test(file.originalname)),
});

const uploadPackage = (req, res, next) => upload.single('package')(req, res, (err) => {
  if (!err) return next();
  if (err instanceof multer.MulterError) {
    return next(new HttpError(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400,
      err.code === 'LIMIT_FILE_SIZE' ? 'Release package exceeds 512 MB' : 'Upload one release package'));
  }
  return next(err);
});

async function sha256File(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

function isNewer(next, current) {
  const a = next.split('.').map(Number);
  const b = current.split('.').map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const diff = (a[i] || 0) - (b[i] || 0);
    if (diff) return diff > 0;
  }
  return false;
}

module.exports = function upgradeRoutes() {
  const r = express.Router();
  r.use(need(PERM));

  const requireAdministrator = (req) => {
    if (!req.access.grants.some((g) => g.role_name === 'Administrator')) throw new HttpError(403, 'Only an Administrator can manage software upgrades');
  };
  const administratorsOnly = (req, _res, next) => {
    try { requireAdministrator(req); next(); } catch (err) { next(err); }
  };
  const loadLogger = async (recorderId, req, c = db()) => {
    const { rows: [rec] } = await c.query(
      `SELECT r.*, g.max_calls_per_logger AS group_max_calls
       FROM recorders r LEFT JOIN recording_groups g ON g.id = r.group_id
       WHERE r.id = $1 AND r.role = 'logger' FOR UPDATE OF r`, [recorderId],
    );
    if (!rec || !req.access.can(PERM, rec.org_unit_id)) throw new HttpError(404, 'Logger not found');
    return rec;
  };

  r.get('/packages', wrap(async (_req, res) => {
    const { rows } = await db().query(
      `SELECT p.id, p.version, p.file_name, p.sha256, p.size_bytes, p.uploaded_at, u.username AS uploaded_by_name
       FROM recorder_upgrade_packages p LEFT JOIN users u ON u.id = p.uploaded_by
       ORDER BY p.uploaded_at DESC, p.id DESC`,
    );
    res.json(rows);
  }));

  r.post('/packages', administratorsOnly, uploadPackage, wrap(async (req, res) => {
    if (!req.file) throw new HttpError(400, 'Release package is required');
    let version;
    try {
      version = str(req.body && req.body.version, 'version', { required: true, max: 30 });
      if (!VERSION_RE.test(version)) throw new HttpError(400, 'version must be a semantic version such as 1.2.3');
    } catch (err) {
      fs.rmSync(req.file.path, { force: true });
      throw err;
    }
    const storageKey = `${crypto.randomUUID()}.zip`;
    const fileName = path.basename(req.file.originalname).replace(/[\\/:*?"<>|]/g, '_').slice(0, 180);
    const target = path.join(paths.upgradesDir(), storageKey);
    try {
      const digest = await sha256File(req.file.path);
      fs.renameSync(req.file.path, target);
      const pkg = await tx(async (c) => {
        const { rows: [row] } = await c.query(
          `INSERT INTO recorder_upgrade_packages (version, file_name, storage_key, sha256, size_bytes, uploaded_by)
           VALUES ($1, $2, $3, $4, $5, $6)
           RETURNING id, version, file_name, sha256, size_bytes, uploaded_at`,
          [version, fileName, storageKey, digest, req.file.size, req.user.id],
        );
        await audit.record({ ...actor(req), action: 'logger.upgrade-package-uploaded', targetType: 'upgrade_package', targetId: row.id,
          details: { version, fileName, sha256: digest, sizeBytes: req.file.size } }, c);
        return row;
      });
      return res.status(201).json(pkg);
    } catch (err) {
      fs.rmSync(target, { force: true });
      throw err;
    } finally {
      fs.rmSync(req.file.path, { force: true });
    }
  }));

  r.get('/requests', wrap(async (req, res) => {
    const { rows } = await db().query(
      `SELECT q.id, q.recorder_id, r.name AS recorder_name, q.package_id, p.version, q.reason, q.status,
              q.requested_at, q.delivered_at, q.installing_at, q.completed_at, q.error
       FROM recorder_upgrade_requests q
       JOIN recorders r ON r.id = q.recorder_id
       JOIN recorder_upgrade_packages p ON p.id = q.package_id
       WHERE r.org_unit_id = ANY($1::bigint[])
       ORDER BY q.id DESC LIMIT 100`,
      [req.access.units(PERM)],
    );
    res.json(rows);
  }));

  r.post('/requests', wrap(async (req, res) => {
    requireAdministrator(req);
    const recorderId = id(req.body && req.body.recorderId, 'recorderId');
    const packageId = id(req.body && req.body.packageId, 'packageId');
    const reason = str(req.body && req.body.reason, 'reason', { required: true, max: 500 });

    const result = await tx(async (c) => {
      // Serialize all upgrade requests so two administrators cannot drain loggers concurrently.
      await c.query('SELECT pg_advisory_xact_lock(681204171)');
      const rec = await loadLogger(recorderId, req, c);
      if (!rec.enabled || rec.mode !== 'active') throw new HttpError(409, 'Logger must be enabled and in service before an upgrade');
      const { rows: [restart] } = await c.query(
        "SELECT id FROM recorder_restart_requests WHERE recorder_id = $1 AND status IN ('pending', 'delivered') FOR UPDATE",
        [rec.id],
      );
      if (restart) throw new HttpError(409, 'Cancel or finish the queued logger restart before requesting a software upgrade');
      if (!topology.isOnline(rec)) throw new HttpError(409, 'Logger is offline');
      if (!rec.status || !rec.status.startedAt) throw new HttpError(409, 'Logger must report a running app instance');
      if (Number((rec.status || {}).upgradeAgentVersion) !== 3) {
        throw new HttpError(409, 'Install the updated signed logger upgrade bootstrap package on this server before using console upgrades');
      }

      const { rows: [pkg] } = await c.query('SELECT * FROM recorder_upgrade_packages WHERE id = $1', [packageId]);
      if (!pkg) throw new HttpError(404, 'Release package not found');
      const currentVersion = String((rec.status || {}).appVersion || '');
      if (!VERSION_RE.test(currentVersion)) throw new HttpError(409, 'Logger must report a supported application version');
      if (!isNewer(pkg.version, currentVersion)) throw new HttpError(409, 'Release version must be newer than the installed logger version');

      const { rows: [pending] } = await c.query(
        "SELECT id FROM recorder_upgrade_requests WHERE status IN ('pending', 'delivered', 'installing') LIMIT 1",
      );
      if (pending) throw new HttpError(409, 'Another logger upgrade is already in progress');

      const safety = await upgradeSafety.evaluate(rec.id, c);
      if (!safety.safe) throw new HttpError(409, `Upgrade is blocked to protect recording continuity: ${safety.reason}`);

      await topology.setRecorderMode(c, {
        recorder: rec, mode: 'draining', reason: `software upgrade to ${pkg.version}: ${reason}`,
        user: req.user, ip: actor(req).ip, moveCalls: true,
      });
      const { rows: [request] } = await c.query(
        `INSERT INTO recorder_upgrade_requests (recorder_id, package_id, requested_by, requested_instance, reason)
         VALUES ($1, $2, $3, $4, $5) RETURNING id, status`,
        [rec.id, pkg.id, req.user.id, rec.status.startedAt, reason],
      );
      await audit.record({ ...actor(req), action: 'logger.upgrade-requested', targetType: 'recorder', targetId: rec.id,
        details: { name: rec.name, requestId: request.id, packageId: pkg.id, version: pkg.version, reason,
          activeCalls: Number((rec.status || {}).activeCalls) || 0, spoolSessions: Number((rec.status || {}).spoolSessions) || 0 } }, c);
      return { ...request, version: pkg.version, recorderName: rec.name };
    });

    res.status(202).json(result);
  }));

  return r;
};
