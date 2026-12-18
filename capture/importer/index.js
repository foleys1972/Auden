#!/usr/bin/env node
'use strict';
/**
 * Import server: pulls recordings and chats from cloud platforms into the recorder console.
 *
 *   node importer/index.js [--config importer/importer.json]
 *
 * importer.json:
 *   {
 *     "consoleUrl": "http://127.0.0.1:3040",
 *     "token": "rec_…",              // Console → Integrations → Recorders → Register (role: Import server)
 *     "spoolDir": "spool",           // optional, relative to this file
 *     "maxParallel": 2,              // integrations imported at the same time
 *     "ffmpegPath": "C:\\tools\\ffmpeg.exe"   // optional; default: ffmpeg next to the repo root, else PATH
 *   }
 * Which platforms to import, their credentials and resume points live in the console: assign an integration
 * (Zoom, Genesys Cloud, Microsoft Teams with chat import, Bloomberg) to this import server on its page.
 * Draining the import server in the console stops new imports; it reaches maintenance once its spool is empty.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { createLogger } = require('../common/logging');
const { ConsoleClient } = require('../common/console-client');
const { Spool } = require('./lib/spool');
const { Media } = require('./lib/media');
const { ZoomConnector } = require('./connectors/zoom');
const { GenesysConnector } = require('./connectors/genesys');
const { TeamsConnector } = require('./connectors/teams');
const { BloombergConnector } = require('./connectors/bloomberg');

const VERSION = '0.1.0';
const CONNECTORS = { zoom: ZoomConnector, genesys_cloud: GenesysConnector, ms_teams: TeamsConnector, bloomberg: BloombergConnector };
const { log, events } = createLogger(); // stdout as before, plus a copy for the console (node events)
const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : d; };

async function main() {
  const cfgPath = path.resolve(arg('config', path.join(__dirname, 'importer.json')));
  if (!fs.existsSync(cfgPath)) throw new Error(`config not found: ${cfgPath} (see the header of importer/index.js)`);
  const local = JSON.parse(fs.readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, ''));
  if (!local.consoleUrl || !local.token) throw new Error('importer.json needs consoleUrl and token');
  const base = path.dirname(cfgPath);
  const spoolDir = path.resolve(base, local.spoolDir || 'spool');
  const tmpDir = path.resolve(base, local.tmpDir || 'tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  const maxParallel = Math.max(1, Number(local.maxParallel) || 2);

  const client = new ConsoleClient(local);
  client.attachEvents(events);
  const spool = new Spool({ dir: spoolDir, client, log });
  const media = new Media({ ffmpegPath: local.ffmpegPath, ffprobePath: local.ffprobePath });
  let mode = 'active';
  let shuttingDown = false;
  let name = '(unregistered)';
  const jobs = new Map(); // integration id -> { job, connector, signature, running, nextAt, lastRunAt, imported, errors }
  const stopping = () => shuttingDown || mode !== 'active';

  const ctxFor = () => ({ client, spool, media, log, tmpDir, stopping });

  /** Picks up assignments, settings changes and unassignments from the console. */
  const refreshJobs = async () => {
    const out = await client.jobs();
    name = out.importer.name;
    if (out.importer.mode) mode = out.importer.mode;
    const seen = new Set();
    for (const job of out.jobs) {
      seen.add(job.id);
      const Cls = CONNECTORS[job.type];
      if (!Cls) continue;
      const cur = jobs.get(job.id);
      if (cur && cur.signature === job.signature) { cur.job.cursors = cur.running ? cur.job.cursors : job.cursors; continue; }
      if (cur && cur.running) { cur.pending = job; continue; } // apply after the current pass
      jobs.set(job.id, { job, connector: new Cls(job, ctxFor()), signature: job.signature, running: false, nextAt: 0, lastRunAt: null, imported: 0, errors: 0 });
      log.info({ integration: job.id, name: job.name, type: job.type }, cur ? 'import settings changed' : 'import assigned to this server');
    }
    for (const [id, j] of jobs) {
      if (!seen.has(id) && !j.running) { jobs.delete(id); log.info({ integration: id }, 'import no longer assigned — stopped'); }
    }
  };

  const runJob = async (j) => {
    j.running = true;
    const c = j.connector;
    const before = JSON.parse(JSON.stringify(c.stats));
    const failures = [];
    let streams = [];
    try {
      streams = c.streams();
      for (const s of streams) {
        if (stopping()) break;
        try {
          await c.runStream(s);
        } catch (err) {
          const st = c.stat(s);
          st.errors++; st.lastError = err.message;
          failures.push(`${s}: ${err.message}`);
          log.warn({ integration: j.job.id, stream: s, err: err.message }, 'import pass failed — retried next pass');
        }
      }
    } finally {
      j.running = false;
      j.lastRunAt = new Date().toISOString();
      j.nextAt = Date.now() + 1000 * Math.max(30, Number(c.cfg.pollSeconds) || 300);
      const delta = {};
      for (const [s, v] of Object.entries(c.stats)) {
        const b = before[s] || { imported: 0, errors: 0 };
        delta[s] = { imported: v.imported - b.imported, errors: v.errors - b.errors };
      }
      const newErrors = Object.values(delta).reduce((a, d) => a + d.errors, 0);
      const added = Object.values(delta).reduce((a, d) => a + d.imported, 0);
      j.imported += added;
      j.errors += newErrors;
      const state = failures.length && failures.length === streams.length ? 'error' : newErrors ? 'degraded' : 'connected';
      const counts = Object.entries(c.stats).map(([s, v]) => `${s} ${v.imported}`).join(', ');
      const lastErr = Object.values(c.stats).map((v) => v.lastError).filter(Boolean).pop();
      const detail = state === 'connected'
        ? `Imported since start: ${counts || 'nothing yet'} · last pass ${j.lastRunAt.slice(11, 16)} UTC (+${added})`
        : `${failures[0] || lastErr || 'errors during import'}`;
      try {
        await client.postStatus(j.job.id, { state, detail, streams: c.stats, lastSuccessAt: state === 'error' ? undefined : j.lastRunAt });
      } catch (err) {
        log.warn({ err: err.message }, 'could not report import status');
      }
      if (j.pending) {
        const job = j.pending;
        jobs.set(job.id, { ...j, job, connector: new CONNECTORS[job.type](job, ctxFor()), signature: job.signature, pending: null, nextAt: 0 });
      }
    }
  };

  const tick = () => {
    if (stopping()) return;
    const busy = [...jobs.values()].filter((j) => j.running).length;
    let free = maxParallel - busy;
    for (const j of jobs.values()) {
      if (free <= 0) break;
      if (j.running || Date.now() < j.nextAt) continue;
      free--;
      runJob(j).catch((err) => log.error({ err: err.message }, 'import run crashed'));
    }
  };

  const beat = async () => {
    try {
      const u = spool.usage();
      const running = [...jobs.values()].filter((j) => j.running).length;
      const r = await client.heartbeat({
        version: VERSION, activeCalls: running, spoolSessions: u.sessions, spoolBytes: u.bytes, uploadErrors: spool.errors,
        sipListening: `importer on ${os.hostname()}`, actualMode: mode === 'draining' && !running && !u.sessions ? 'maintenance' : mode,
        imports: [...jobs.values()].map((j) => ({ integrationId: j.job.id, type: j.job.type, running: j.running, lastRunAt: j.lastRunAt, imported: j.imported, errors: j.errors })),
      });
      if (r && r.mode && r.mode !== mode) { log.info({ from: mode, to: r.mode }, 'mode changed by the console'); mode = r.mode; }
    } catch (err) {
      log.warn({ err: err.message }, 'heartbeat failed (console unreachable?) — imports continue into the spool');
    }
  };

  spool.start();
  await refreshJobs().catch((err) => log.warn({ err: err.message }, 'could not load import jobs yet — retrying'));
  log.info({ importer: name, jobs: jobs.size, spool: spoolDir, ffmpeg: media.ffmpeg }, `import server ${VERSION} started`);
  await beat();
  const timers = [
    setInterval(() => refreshJobs().catch((err) => log.warn({ err: err.message }, 'could not refresh import jobs')), 30000),
    setInterval(tick, 5000),
    setInterval(beat, 15000),
  ];
  setImmediate(tick);

  const shutdown = async (sig) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info({ sig }, 'stopping: finishing the current step, then uploading what is spooled');
    timers.forEach(clearInterval);
    const until = Date.now() + 60000;
    while ([...jobs.values()].some((j) => j.running) && Date.now() < until) await new Promise((r) => setTimeout(r, 500));
    await spool.runOnce().catch(() => {});
    spool.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  log.error({ err: err.message }, 'import server failed to start');
  process.exit(1);
});
