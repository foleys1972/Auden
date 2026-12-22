'use strict';
/**
 * The console's own check of its PostgreSQL database, for Estate health and the alert rules.
 *
 * Every 10 s a SELECT 1 is timed through the pool (so a pool with every connection busy shows as slow, as it is for
 * users). Every minute the server's details are read as well: version, uptime, database size and connections.
 * The state is kept in memory, so it can still be reported while the database cannot be reached: /api/health
 * gives the bare state without a session, and the Estate health page shows the rest.
 *
 *   ok    answering within SLOW_MS and no request waiting for a connection
 *   slow  answering, but slower than SLOW_MS or requests are queued for a connection
 *   down  the last check failed or timed out
 */
const { db } = require('../db');

const EVERY_MS = 10000;
const DETAILS_EVERY_MS = 60000;
const TIMEOUT_MS = 5000;
const SLOW_MS = 500;
const OUTAGE_REMEMBER_MS = 15 * 60000; // a recovered outage stays listed (and alerted) for this long

const state = {
  state: 'unknown', slowSince: null, latencyMs: null, checkedAt: null, lastOkAt: null, downSince: null, lastError: null, failures: 0,
  lastOutage: null, // { from, to, seconds, error }
  details: null, detailsAt: 0,
};
let log = null;
let timer = null;

/** Database name, host and port from the pool's connection settings: never the user name or password. */
function target() {
  try {
    const p = db().options || {};
    if (p.connectionString) {
      const u = new URL(p.connectionString);
      return { host: u.hostname || 'localhost', port: Number(u.port) || 5432, database: decodeURIComponent(u.pathname.replace(/^\//, '')) || null };
    }
    return { host: p.host || 'localhost', port: Number(p.port) || 5432, database: p.database || null };
  } catch { return null; }
}

function withTimeout(promise, ms) {
  let t;
  return Promise.race([promise, new Promise((_, reject) => { t = setTimeout(() => reject(new Error(`no answer within ${ms / 1000} s`)), ms); })])
    .finally(() => clearTimeout(t));
}

async function readDetails() {
  const { rows: [d] } = await withTimeout(db().query(
    `SELECT current_setting('server_version') AS version,
            EXTRACT(EPOCH FROM now() - pg_postmaster_start_time())::bigint AS uptime_s,
            pg_database_size(current_database())::bigint AS size_bytes,
            (SELECT COUNT(*) FROM pg_stat_activity WHERE datname = current_database())::int AS connections,
            current_setting('max_connections')::int AS max_connections,
            pg_is_in_recovery() AS read_only`,
  ), TIMEOUT_MS);
  state.details = {
    version: d.version, uptimeSeconds: Number(d.uptime_s), sizeBytes: Number(d.size_bytes),
    connections: d.connections, maxConnections: d.max_connections, readOnly: d.read_only,
  };
  state.detailsAt = Date.now();
}

async function check() {
  const started = Date.now();
  const now = new Date();
  try {
    await withTimeout(db().query('SELECT 1'), TIMEOUT_MS);
    state.latencyMs = Date.now() - started;
    if (state.downSince) {
      const seconds = Math.round((now - new Date(state.downSince)) / 1000);
      state.lastOutage = { from: state.downSince, to: now.toISOString(), seconds, error: state.lastError };
      if (log) log.warn({ seconds, error: state.lastError }, 'database reachable again');
    }
    state.downSince = null;
    state.failures = 0;
    state.lastOkAt = now.toISOString();
    if (Date.now() - state.detailsAt >= DETAILS_EVERY_MS) await readDetails().catch(() => {});
    const waiting = pool().waiting;
    state.state = state.latencyMs > SLOW_MS || waiting > 0 ? 'slow' : 'ok';
    state.slowSince = state.state === 'slow' ? state.slowSince || now.toISOString() : null;
  } catch (err) {
    state.failures += 1;
    state.lastError = err.message || String(err);
    state.latencyMs = null;
    if (!state.downSince) {
      state.downSince = now.toISOString();
      if (log) log.error({ err: state.lastError }, 'database not reachable');
    }
    state.state = 'down';
    state.slowSince = null;
  } finally {
    state.checkedAt = now.toISOString();
  }
}

function pool() {
  try {
    const p = db();
    return { size: p.totalCount, idle: p.idleCount, waiting: p.waitingCount, max: (p.options && p.options.max) || null };
  } catch { return { size: 0, idle: 0, waiting: 0, max: null }; }
}

const CONN_AMBER_PCT = 80;
const CONN_RED_PCT = 95;

/**
 * Red / amber / green, with the reasons, for Estate health.
 *   red    not reachable, read-only (a standby: nothing can be saved), or connections at 95% of the server's maximum
 *   amber  slow to answer, requests queued for a connection, connections at 80%, an outage in the last 15 minutes,
 *          or not yet checked
 *   green  none of those
 */
function rag(recent) {
  const red = [];
  const amber = [];
  const d = state.details;
  const connPct = d && d.maxConnections ? Math.round((d.connections / d.maxConnections) * 100) : 0;
  if (state.state === 'down') red.push(`Not reachable${state.lastError ? `: ${state.lastError}` : ''}`);
  if (state.state === 'unknown') amber.push('Not checked yet');
  if (state.state !== 'down') {
    if (d && d.readOnly) red.push('Read-only: the console is connected to a standby, so nothing can be saved');
    if (connPct >= CONN_RED_PCT) red.push(`${connPct}% of the server's connections in use`);
    else if (connPct >= CONN_AMBER_PCT) amber.push(`${connPct}% of the server's connections in use`);
    if (state.latencyMs != null && state.latencyMs > SLOW_MS) amber.push(`Slow to answer (${state.latencyMs} ms, over ${SLOW_MS} ms)`);
    const waiting = pool().waiting;
    if (waiting > 0) amber.push(`${waiting} request(s) waiting for a free connection`);
    if (recent) amber.push(`Was not reachable for ${recent.seconds} s, until ${recent.to}`);
  }
  return { status: red.length ? 'red' : amber.length ? 'amber' : 'green', reasons: [...red, ...amber] };
}

/** What Estate health shows. */
function view() {
  const recent = state.lastOutage && Date.now() - new Date(state.lastOutage.to).getTime() < OUTAGE_REMEMBER_MS ? state.lastOutage : null;
  return {
    rag: rag(recent),
    state: state.state, slowSince: state.slowSince, latencyMs: state.latencyMs, slowMs: SLOW_MS, checkedAt: state.checkedAt, lastOkAt: state.lastOkAt,
    downSince: state.downSince, failures: state.failures, error: state.state === 'down' ? state.lastError : null,
    recentOutage: recent, target: target(), pool: pool(), server: state.details,
  };
}

function start(logger) {
  log = logger;
  if (timer) return;
  check();
  timer = setInterval(check, EVERY_MS);
  timer.unref();
}

module.exports = { start, view, check, SLOW_MS, OUTAGE_REMEMBER_MS };
