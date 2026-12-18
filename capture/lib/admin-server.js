const path = require('path');
const fs = require('fs').promises;
const express = require('express');
const cookieParser = require('cookie-parser');
const mountUiApi = require('./routes/ui-api');

function deepMerge(a, b) {
  const out = { ...a };
  for (const k of Object.keys(b || {})) {
    if (b[k] && typeof b[k] === 'object' && !Array.isArray(b[k])) {
      out[k] = deepMerge(a[k] || {}, b[k]);
    } else {
      out[k] = b[k];
    }
  }
  return out;
}

function validatePayload(body) {
  const err = [];
  const { drachtio, rtpengine, admin } = body;
  if (!drachtio || typeof drachtio !== 'object') err.push('drachtio required');
  if (!rtpengine || typeof rtpengine !== 'object') err.push('rtpengine required');
  if (drachtio) {
    if (typeof drachtio.host !== 'string' || !drachtio.host.trim()) err.push('drachtio.host');
    const p = Number(drachtio.port);
    if (!Number.isInteger(p) || p < 1 || p > 65535) err.push('drachtio.port');
    if (typeof drachtio.secret !== 'string') err.push('drachtio.secret');
  }
  if (rtpengine) {
    if (!rtpengine.remote || typeof rtpengine.remote !== 'object') err.push('rtpengine.remote');
    else {
      if (typeof rtpengine.remote.host !== 'string' || !rtpengine.remote.host.trim()) err.push('rtpengine.remote.host');
      const rp = Number(rtpengine.remote.port);
      if (!Number.isInteger(rp) || rp < 1 || rp > 65535) err.push('rtpengine.remote.port');
    }
    const lp = Number(rtpengine.localPort);
    if (!Number.isInteger(lp) || lp < 1 || lp > 65535) err.push('rtpengine.localPort');
  }
  if (admin !== undefined && admin !== null) {
    if (typeof admin !== 'object') err.push('admin');
    else {
      if (typeof admin.host !== 'string' || !admin.host.trim()) err.push('admin.host');
      const ap = Number(admin.port);
      if (!Number.isInteger(ap) || ap < 1 || ap > 65535) err.push('admin.port');
    }
  }
  return err;
}

function normalizeAdmin(a) {
  if (!a || typeof a !== 'object') return { enabled: true, host: '127.0.0.1', port: 3030 };
  return {
    enabled: a.enabled !== false,
    host: String(a.host || '127.0.0.1').trim(),
    port: Number(a.port) || 3030
  };
}

module.exports = async function startAdminServer(logger) {
  const config = require('config');
  if (!config.has('admin') || config.get('admin.enabled') === false) {
    return;
  }

  const adminCfg = config.get('admin');
  const configDir = path.join(__dirname, '..', 'config');
  const defaultPath = path.join(configDir, 'default.json');
  const localPath = path.join(configDir, 'local.json');

  async function readJsonSafe(p) {
    const raw = await fs.readFile(p, 'utf8');
    return JSON.parse(raw);
  }

  async function loadMerged() {
    const def = await readJsonSafe(defaultPath);
    let loc = {};
    try {
      loc = await readJsonSafe(localPath);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    return deepMerge(def, loc);
  }

  const app = express();
  app.use(cookieParser());
  app.use(express.json({ limit: '1mb' }));

  const { requireConfigAccess } = mountUiApi(app, logger);

  app.get('/api/config', requireConfigAccess, async (req, res) => {
    try {
      const merged = await loadMerged();
      res.json({
        drachtio: merged.drachtio,
        rtpengine: merged.rtpengine,
        admin: normalizeAdmin(merged.admin)
      });
    } catch (e) {
      logger.error(e, 'admin GET /api/config failed');
      res.status(500).json({ error: String(e.message || e) });
    }
  });

  app.post('/api/config', requireConfigAccess, async (req, res) => {
    const errors = validatePayload(req.body);
    if (errors.length) {
      return res.status(400).json({ error: 'Validation failed', details: errors });
    }
    try {
      const { drachtio, rtpengine, admin } = req.body;
      let localOnly = {};
      try {
        localOnly = await readJsonSafe(localPath);
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
      localOnly.drachtio = drachtio;
      localOnly.rtpengine = rtpengine;
      if (admin !== undefined && admin !== null) {
        localOnly.admin = normalizeAdmin(admin);
      }
      await fs.writeFile(localPath, `${JSON.stringify(localOnly, null, 2)}\n`, 'utf8');
      res.json({
        ok: true,
        restartRequired: true,
        message: 'Saved to config/local.json. Restart the application for all changes to take effect.'
      });
    } catch (e) {
      logger.error(e, 'admin POST /api/config failed');
      res.status(500).json({ error: String(e.message || e) });
    }
  });

  app.get('/api/health', (req, res) => {
    res.json({ ok: true, service: 'siprec-admin' });
  });

  const { runHealthDashboard } = require('./health-dashboard');
  app.get('/api/health/dashboard', async (req, res) => {
    try {
      const merged = await loadMerged();
      const { getPool } = require('./db');
      const data = await runHealthDashboard({ logger, getPool, config: merged });
      res.json(data);
    } catch (e) {
      logger.error(e, 'GET /api/health/dashboard failed');
      res.status(500).json({ error: String(e.message || e) });
    }
  });

  app.use((req, res, next) => {
    if (req.path.startsWith('/api') && !res.headersSent) {
      return res.status(404).json({ error: 'API route not found', path: req.path });
    }
    next();
  });

  const publicDir = path.join(__dirname, '..', 'public');
  app.use(express.static(publicDir));

  const host = adminCfg.host || '127.0.0.1';
  const port = Number(adminCfg.port) || 3030;

  const recordingService = require('./services/recording-service');
  const { getPool } = require('./db');
  setInterval(() => {
    recordingService.deleteExpired(getPool(), logger).catch((e) => logger.warn(e, 'retention cleanup'));
  }, 60 * 60 * 1000);

  app.listen(port, host, () => {
    logger.info(`Admin UI: http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}/`);
  });
};
