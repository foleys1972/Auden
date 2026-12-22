'use strict';
process.env.TZ = 'UTC'; // the console works in UTC; screens show local time from the stored UTC instants
// normal priority: below normal, a busy server starved the console of CPU, heartbeats timed out and routers lost their
// loggers (09 Nov 10:29). Its heavy work (ffmpeg) runs below normal on its own.
/**
 * Auden Capture — API + web UI.
 *
 *   node server/index.js
 *
 * Config (config/local.json or env): postgres.connectionString / DATABASE_URL,
 * console.host / CONSOLE_HOST (default 127.0.0.1), console.port / CONSOLE_PORT (default 3040).
 */
const fs = require('fs');
const path = require('path');
const express = require('express');
const cookieParser = require('cookie-parser');
const pino = require('pino');
const config = require('./config');
const dbm = require('./db');
const auth = require('./auth');
const audit = require('./services/audit');
const exportsSvc = require('./services/exports');
const retention = require('./services/retention');
const settings = require('./services/settings');
const paths = require('./paths');
const { errorHandler } = require('./http');

const log = pino({ level: process.env.LOG_LEVEL || 'info' });
const cfg = config.get('console') || {};
const HOST = process.env.CONSOLE_HOST || cfg.host || '127.0.0.1';
const PORT = Number(process.env.CONSOLE_PORT || cfg.port || 3040);
const WEB_DIST = paths.app('web', 'dist');

function startJobs() {
  const hourly = async () => {
    try {
      const expired = await exportsSvc.expire();
      if (expired) log.info(`expired ${expired} export(s)`);
      const { eventRetentionDays } = await settings.get('monitoring');
      const purgedEvents = await require('./services/node-events').purgeOlderThan(eventRetentionDays);
      if (purgedEvents) log.info(`removed ${purgedEvents} node log entries older than ${eventRetentionDays} days`);
      await require('./services/processing').cleanup();
      if ((await settings.get('retention')).autoPurge) {
        const out = await retention.purge({ limit: 5000 });
        if (out.purged || out.failed.length) {
          await audit.record({ user: null, action: 'retention.purge-run', details: { ...out, automatic: true } });
          log.info(out, 'retention purge');
        }
      }
    } catch (err) {
      log.error({ err }, 'scheduled job failed');
    }
  };
  setTimeout(hourly, 30 * 1000);
  setInterval(hourly, 60 * 60 * 1000);
}

function securityHeaders(req, res, next) {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': [
      "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:", "media-src 'self' blob:", "connect-src 'self'",
      "font-src 'self' data:", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'self'",
    ].join('; '),
  });
  next();
}

async function main() {
  log.info({ files: paths.APP_ROOT, home: paths.ROOT, web: fs.existsSync(WEB_DIST) }, 'console starting');
  await dbm.open(log);
  await require('./bootstrap')(log);
  await exportsSvc.failInterrupted();

  const app = express();
  app.disable('x-powered-by');
  // behind a TLS proxy set console.trustProxy (true, a hop count, or the proxy's address) so req.secure follows X-Forwarded-Proto
  if (cfg.trustProxy !== undefined) app.set('trust proxy', cfg.trustProxy);
  app.use(securityHeaders);
  app.use(cookieParser());
  app.use(express.json({ limit: '2mb' }));

  // the process answers (ok) and, without a session, the bare state of its database (services/db-health.js)
  app.get('/api/health', (req, res) => res.json({ ok: true, database: require('./services/db-health').view().state }));
  app.use('/api/auth', require('./routes/auth')());
  app.use('/api/ingest', require('./routes/ingest')(log)); // recorder nodes: bearer token, not a user session
  app.use('/api/join', require('./routes/join')()); // new servers ask to join; an admin approves (no session)
  app.use('/api', auth.authenticate);
  app.use('/api/org', require('./routes/org')());
  app.use('/api/users', require('./routes/users')());
  app.use('/api/recordings', require('./routes/recordings')());
  app.use('/api/reports', require('./routes/reports')());
  app.use('/api/live-calls', require('./routes/live')());
  app.use('/api/live-view', require('./routes/live-view')());
  app.use('/api/holds', require('./routes/holds')());
  app.use('/api/exports', require('./routes/exports')(log));
  const integrationRoutes = require('./routes/integrations')();
  app.use('/api/integrations', integrationRoutes.integrations);
  app.use('/api/identities', integrationRoutes.identities);
  app.use('/api/recorders', require('./routes/recorders')());
  app.use('/api/monitoring', require('./routes/monitoring')());
  app.use('/api/transcription', require('./routes/transcription')());
  app.use('/api/upgrades', require('./routes/upgrades')());
  app.use('/api', require('./routes/topology')());
  app.use('/api', require('./routes/admin')());
  app.use('/api', (req, res) => res.status(404).json({ error: `No such API route: ${req.method} ${req.path}` }));

  if (fs.existsSync(WEB_DIST)) {
    app.use(express.static(WEB_DIST, { index: false, maxAge: '1h' }));
    // the page shell is never cached, so a browser picks up a new build on its next load (the assets are content-hashed)
    app.get('*', (req, res) => { res.set('Cache-Control', 'no-cache'); res.sendFile(path.join(WEB_DIST, 'index.html')); });
  } else {
    app.get('/', (req, res) => res.type('text').send('Web UI not built yet: run "npm run web:build" (or "npm run web:dev" for development).'));
  }
  app.use(errorHandler(log));

  startJobs();
  require('./connectors/manager').startConnectorManager(log);
  const topology = require('./services/topology');
  setInterval(() => topology.runWindows(log).catch((err) => log.error({ err }, 'maintenance window job failed')), 30000);
  require('./services/sip-probe').start(log);   // the console's own SIP check of routers and loggers, every 10 s
  require('./services/db-health').start(log);   // the console's own check of its database, every 10 s
  require('./services/alerts').start(log);      // alert rules every 15 s
  require('./services/forwarding').start(log);  // alerts, logs and audit to email / Teams / webhooks / syslog
  require('./services/processing').start(log);  // logger uploads: speech check, transcription, combining, then archive
  require('./services/cdr').start(log);         // CUCM CDR files: import and match to recordings
  require('./services/archive-lock').start(log); // WORM store: COMPLIANCE retention and legal holds on archived files
  require('./services/evidence-seal').start(log); // signed, chained Merkle seals over archived recordings and the audit head
  {
    // the store new recordings go to: an S3 store must be reachable with Object Lock on, or nothing can be archived
    const archive = require('./services/archive-store');
    const s = archive.get(archive.defaultName());
    log.info(`archive store for new recordings: ${s.name} (${s.type}${s.worm ? ', WORM' : ', not WORM'})`);
    if (s.check) s.check().catch((err) => log.error({ err: err.message }, 'archive store not usable — recordings stay in data/processing until it is'));
  }
  // HTTPS when a certificate is configured (console.tlsCert / console.tlsKey, PEM files); otherwise HTTP
  if (cfg.tlsCert && cfg.tlsKey) {
    const tls = { cert: fs.readFileSync(path.resolve(paths.ROOT, cfg.tlsCert)), key: fs.readFileSync(path.resolve(paths.ROOT, cfg.tlsKey)), minVersion: 'TLSv1.2' };
    require('https').createServer(tls, app).listen(PORT, HOST, () => log.info(`Auden Capture on https://${HOST}:${PORT}/`));
  } else {
    app.listen(PORT, HOST, () => log.info(`Auden Capture on http://${HOST}:${PORT}/`));
  }
}

main().catch((err) => {
  log.error({ err }, 'console failed to start');
  process.exit(1);
});
