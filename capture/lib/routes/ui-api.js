const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const { signUser, verifyToken } = require('../auth-core');
const { getToken, requireAuth, requireRole } = require('../middleware/auth');
const recordingService = require('../services/recording-service');
const { allowedOrgIdsForUser, descendantOrgIds } = require('../services/org-scope');
const {
  getConfigRecordingDirs,
  getConfigRecordingRootsResolved,
  getAllowedRootsForBrowseAndSave,
  getExpandedRecordingDirs,
  isRecordingDirsOverrideActive,
  getMetadataSearchDirs
} = require('../rtpengine-recording-dirs');
const { browseUnderRoots, filterPathsUnderAllowedRoots } = require('../recording-dirs-browse');
const { readOverrideFile, writeOverrideFile } = require('../recording-dirs-override');
const { restartPcapFolderWatcher } = require('../pcap-folder-watcher');

function requireDownloadRole(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Authentication required' });
  if (['auditor', 'org_admin', 'super_admin'].includes(req.user.role)) return next();
  return res.status(403).json({ error: 'Your role cannot download files' });
}

module.exports = function mountUiApi(app, logger) {
  const { getPool } = require('../db');
  const pool = () => getPool();

  app.post('/api/auth/login', async (req, res) => {
    const email = (req.body && req.body.email) || '';
    const password = (req.body && req.body.password) || '';
    if (!email || !password) {
      return res.status(400).json({ error: 'email and password required' });
    }
    try {
      const { rows } = await pool().query(
        'SELECT id, org_id, email, password_hash, role FROM users WHERE lower(email) = lower($1)',
        [email.trim()]
      );
      if (!rows.length || !bcrypt.compareSync(password, rows[0].password_hash)) {
        return res.status(401).json({ error: 'Invalid email or password' });
      }
      const u = rows[0];
      const token = signUser(u);
      res.cookie('siprec_token', token, {
        httpOnly: true,
        sameSite: 'lax',
        maxAge: 12 * 60 * 60 * 1000,
        path: '/'
      });
      res.json({
        token,
        user: {
          id: u.id,
          email: u.email,
          role: u.role,
          orgId: u.org_id
        }
      });
    } catch (e) {
      logger.error(e, 'login failed');
      res.status(500).json({ error: 'Login failed' });
    }
  });

  app.post('/api/auth/logout', (req, res) => {
    res.clearCookie('siprec_token', { path: '/' });
    res.json({ ok: true });
  });

  app.get('/api/me', requireAuth, (req, res) => {
    res.json({
      id: req.user.sub,
      email: req.user.email,
      role: req.user.role,
      orgId: req.user.orgId
    });
  });

  app.get('/api/orgs', requireAuth, async (req, res) => {
    try {
      const allowed = await allowedOrgIdsForUser(pool(), req.user);
      const { rows } = await pool().query(
        `SELECT id, parent_id, name, retention_days, created_at FROM orgs
         WHERE id = ANY($1::bigint[]) ORDER BY name`,
        [allowed]
      );
      res.json({ orgs: rows });
    } catch (e) {
      logger.error(e, 'GET /api/orgs');
      res.status(500).json({ error: String(e.message || e) });
    }
  });

  app.post('/api/orgs', requireAuth, requireRole('super_admin'), async (req, res) => {
    const { name, parent_id: parentId, retention_days: retentionDays } = req.body || {};
    if (!name || typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ error: 'name required' });
    }
    const rd = Number(retentionDays) || 90;
    try {
      const { rows } = await pool().query(
        'INSERT INTO orgs (parent_id, name, retention_days) VALUES ($1, $2, $3) RETURNING id, parent_id, name, retention_days, created_at',
        [parentId == null ? null : Number(parentId), name.trim(), rd]
      );
      res.status(201).json(rows[0]);
    } catch (e) {
      logger.error(e, 'POST /api/orgs');
      res.status(500).json({ error: String(e.message || e) });
    }
  });

  app.patch('/api/orgs/:id', requireAuth, async (req, res) => {
    const id = Number(req.params.id);
    const { retention_days: retentionDays } = req.body || {};
    if (!Number.isInteger(retentionDays) || retentionDays < 1) {
      return res.status(400).json({ error: 'retention_days must be a positive integer' });
    }
    try {
      const allowed = await allowedOrgIdsForUser(pool(), req.user);
      if (!allowed.includes(id)) return res.status(403).json({ error: 'Forbidden' });
      if (req.user.role !== 'super_admin' && req.user.role !== 'org_admin') {
        return res.status(403).json({ error: 'Forbidden' });
      }
      await pool().query('UPDATE orgs SET retention_days = $1 WHERE id = $2', [retentionDays, id]);
      res.json({ ok: true });
    } catch (e) {
      logger.error(e, 'PATCH /api/orgs');
      res.status(500).json({ error: String(e.message || e) });
    }
  });

  app.get('/api/users', requireAuth, async (req, res) => {
    try {
      let orgIds;
      if (req.user.role === 'super_admin') {
        const { rows } = await pool().query('SELECT id FROM orgs');
        orgIds = rows.map((r) => r.id);
      } else if (req.user.role === 'org_admin') {
        orgIds = await descendantOrgIds(pool(), req.user.orgId);
      } else {
        return res.status(403).json({ error: 'Forbidden' });
      }
      const { rows } = await pool().query(
        `SELECT u.id, u.email, u.role, u.org_id, u.created_at, o.name AS org_name
         FROM users u JOIN orgs o ON o.id = u.org_id
         WHERE u.org_id = ANY($1::bigint[])
         ORDER BY u.email`,
        [orgIds]
      );
      res.json({ users: rows });
    } catch (e) {
      logger.error(e, 'GET /api/users');
      res.status(500).json({ error: String(e.message || e) });
    }
  });

  app.post('/api/users', requireAuth, async (req, res) => {
    const { email, password, role, org_id: orgId } = req.body || {};
    if (!email || !password || !role || orgId == null) {
      return res.status(400).json({ error: 'email, password, role, org_id required' });
    }
    const allowedRoles = ['super_admin', 'org_admin', 'auditor', 'viewer'];
    if (!allowedRoles.includes(role)) return res.status(400).json({ error: 'invalid role' });
    if (req.user.role !== 'super_admin' && req.user.role !== 'org_admin') {
      return res.status(403).json({ error: 'Forbidden' });
    }
    if (role === 'super_admin' && req.user.role !== 'super_admin') {
      return res.status(403).json({ error: 'Only super admins can create super_admin users' });
    }
    try {
      const subtree = await descendantOrgIds(pool(), req.user.orgId);
      const oid = Number(orgId);
      if (req.user.role === 'org_admin' && !subtree.includes(oid)) {
        return res.status(403).json({ error: 'Org not in your scope' });
      }
      const hash = bcrypt.hashSync(String(password), 12);
      const { rows } = await pool().query(
        `INSERT INTO users (org_id, email, password_hash, role) VALUES ($1, $2, $3, $4)
         RETURNING id, email, role, org_id, created_at`,
        [oid, String(email).trim().toLowerCase(), hash, role]
      );
      res.status(201).json(rows[0]);
    } catch (e) {
      if (e.code === '23505') return res.status(409).json({ error: 'Email already exists' });
      logger.error(e, 'POST /api/users');
      res.status(500).json({ error: String(e.message || e) });
    }
  });

  app.get('/api/pcap-ingest', requireAuth, (req, res) => {
    try {
      const activity = require('../pcap-ingest-activity');
      const spool = activity.listDirFiles();
      const recentEvents = activity.recent();
      const { getWatchOptionsForApi } = require('../pcap-folder-watcher');
      res.json({
        ...spool,
        recentEvents,
        watch: getWatchOptionsForApi()
      });
    } catch (e) {
      logger.error(e, 'GET /api/pcap-ingest');
      res.status(500).json({ error: String(e.message || e) });
    }
  });

  app.get('/api/recording-dirs', requireAuth, (req, res) => {
    try {
      const configRoots = getConfigRecordingRootsResolved();
      const browseRoots = getAllowedRootsForBrowseAndSave();
      const raw = readOverrideFile();
      const selPcap =
        raw && Array.isArray(raw.pcapDirs) && raw.pcapDirs.length ? raw.pcapDirs : [];
      const selMeta =
        raw && Array.isArray(raw.metadataDirs) && raw.metadataDirs.length ? raw.metadataDirs : [];
      const validPcap = filterPathsUnderAllowedRoots(selPcap, browseRoots);
      const validMeta = filterPathsUnderAllowedRoots(selMeta, browseRoots);
      res.json({
        configRoots,
        browseRoots,
        pcapDirs: validPcap,
        metadataDirs: validMeta,
        selectedDirs: validPcap,
        selectedMetadataDirs: validMeta,
        overrideActive: isRecordingDirsOverrideActive(),
        metadataSearchActive: validMeta.length > 0,
        effectivePcapDirs: getExpandedRecordingDirs(),
        effectiveMetadataDirs: getMetadataSearchDirs(),
        effectiveDirs: getExpandedRecordingDirs(),
        rawOverridePresent: raw !== null,
        canEdit: ['org_admin', 'super_admin'].includes(req.user.role)
      });
    } catch (e) {
      logger.error(e, 'GET /api/recording-dirs');
      res.status(500).json({ error: String(e.message || e) });
    }
  });

  app.get('/api/recording-dirs/browse', requireAuth, (req, res) => {
    try {
      const pathParam = req.query.path != null ? String(req.query.path) : '';
      const roots = getAllowedRootsForBrowseAndSave();
      const result = browseUnderRoots(pathParam, roots);
      res.json(result);
    } catch (e) {
      logger.error(e, 'GET /api/recording-dirs/browse');
      res.status(500).json({ error: String(e.message || e) });
    }
  });

  app.put('/api/recording-dirs', requireAuth, requireRole('org_admin', 'super_admin'), async (req, res) => {
    try {
      const body = req.body || {};
      let pcapDirs = Array.isArray(body.pcapDirs) ? body.pcapDirs : null;
      if (pcapDirs === null && Array.isArray(body.dirs)) pcapDirs = body.dirs;
      const metadataDirs = Array.isArray(body.metadataDirs) ? body.metadataDirs : [];
      if (!Array.isArray(pcapDirs)) {
        return res.status(400).json({
          error:
            'Body must include pcapDirs: string[] (empty = use config defaults). Optionally metadataDirs: string[] for rtpengine-meta-*.txt folders.'
        });
      }
      const allowedRoots = getAllowedRootsForBrowseAndSave();
      const validPcap = pcapDirs.length === 0 ? [] : filterPathsUnderAllowedRoots(pcapDirs, allowedRoots);
      const validMeta = metadataDirs.length === 0 ? [] : filterPathsUnderAllowedRoots(metadataDirs, allowedRoots);
      if (pcapDirs.length && !validPcap.length) {
        return res.status(400).json({ error: 'No valid PCAP directories under configured volume mounts' });
      }
      if (metadataDirs.length && !validMeta.length) {
        return res.status(400).json({ error: 'No valid metadata directories under configured volume mounts' });
      }
      writeOverrideFile({ pcapDirs: validPcap, metadataDirs: validMeta }, logger);
      await restartPcapFolderWatcher(logger);
      res.json({
        ok: true,
        pcapDirs: validPcap,
        metadataDirs: validMeta,
        selectedDirs: validPcap,
        overrideActive: isRecordingDirsOverrideActive(),
        metadataSearchActive: validMeta.length > 0,
        effectivePcapDirs: getExpandedRecordingDirs(),
        effectiveMetadataDirs: getMetadataSearchDirs(),
        effectiveDirs: getExpandedRecordingDirs()
      });
    } catch (e) {
      logger.error(e, 'PUT /api/recording-dirs');
      res.status(500).json({ error: String(e.message || e) });
    }
  });

  app.get('/api/recordings', requireAuth, async (req, res) => {
    const q = req.query.q || '';
    const orgId = req.query.orgId;
    const from = req.query.from || '';
    const to = req.query.to || '';
    const limit = req.query.limit;
    const offset = req.query.offset;
    try {
      const jwtUser = {
        role: req.user.role,
        orgId: req.user.orgId
      };
      const { rows, total } = await recordingService.search(pool(), jwtUser, {
        q,
        orgId,
        from,
        to,
        limit,
        offset
      });
      res.json({ recordings: rows, total });
    } catch (e) {
      logger.error(e, 'GET /api/recordings');
      res.status(500).json({ error: String(e.message || e) });
    }
  });

  app.patch('/api/recordings/:id', requireAuth, async (req, res) => {
    const id = Number(req.params.id);
    const { legal_hold: legalHold, notes } = req.body || {};
    try {
      const jwtUser = { role: req.user.role, orgId: req.user.orgId };
      if (legalHold !== undefined) {
        if (!['org_admin', 'super_admin'].includes(req.user.role)) {
          return res.status(403).json({ error: 'Only org admins can change legal hold' });
        }
        const r = await recordingService.setLegalHold(pool(), jwtUser, id, !!legalHold);
        if (!r.ok) return res.status(r.error === 'Forbidden' ? 403 : 404).json({ error: r.error });
      }
      if (notes !== undefined) {
        if (!['auditor', 'org_admin', 'super_admin'].includes(req.user.role)) {
          return res.status(403).json({ error: 'Forbidden' });
        }
        const row = await recordingService.getById(pool(), jwtUser, id);
        if (!row) return res.status(404).json({ error: 'Not found' });
        await pool().query('UPDATE recordings SET notes = $1 WHERE id = $2', [String(notes), id]);
      }
      const row = await recordingService.getById(pool(), jwtUser, id);
      res.json(row);
    } catch (e) {
      logger.error(e, 'PATCH /api/recordings');
      res.status(500).json({ error: String(e.message || e) });
    }
  });

  async function sendRecordingFile(req, res, attachment) {
    const jwtUser = { role: req.user.role, orgId: req.user.orgId };
    const row = await recordingService.getById(pool(), jwtUser, Number(req.params.id));
    if (!row) {
      return res.status(404).json({ error: 'Not found' });
    }
    const fp = row.storage_path;
    if (!fs.existsSync(fp)) {
      return res.status(404).json({ error: 'File missing on disk' });
    }
    const mime = row.mime_type || recordingService.guessMime(row.filename);
    res.setHeader('Content-Type', mime);
    if (attachment) {
      res.setHeader('Content-Disposition', `attachment; filename="${path.basename(fp)}"`);
    } else {
      res.setHeader('Accept-Ranges', 'bytes');
    }
    const st = fs.statSync(fp);
    res.setHeader('Content-Length', st.size);
    fs.createReadStream(fp).pipe(res);
  }

  app.get('/api/recordings/:id/stream', requireAuth, async (req, res) => {
    try {
      await sendRecordingFile(req, res, false);
    } catch (e) {
      logger.error(e, 'stream');
      if (!res.headersSent) res.status(500).json({ error: 'Stream failed' });
    }
  });

  app.get('/api/recordings/:id/download', requireAuth, requireDownloadRole, async (req, res) => {
    try {
      await sendRecordingFile(req, res, true);
    } catch (e) {
      logger.error(e, 'download');
      if (!res.headersSent) res.status(500).json({ error: 'Download failed' });
    }
  });

  function requireConfigAccess(req, res, next) {
    const envTok = process.env.SIPREC_ADMIN_TOKEN;
    if (envTok) {
      const auth = req.get('Authorization');
      if (auth === `Bearer ${envTok}`) return next();
    }
    try {
      const t = getToken(req);
      if (!t) return res.status(401).json({ error: 'Unauthorized' });
      const u = verifyToken(t);
      if (u.role === 'super_admin') return next();
      return res.status(403).json({ error: 'Forbidden' });
    } catch (e) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
  }

  return { requireConfigAccess };
};
