'use strict';
/**
 * Node events: log entries captured on every logger, router and import server (common/logging.js) and sent
 * with their heartbeats. One searchable store for triage across the estate; forwarded to SIEMs by channels
 * that ask for logs (services/forwarding.js).
 */
const { db } = require('../db');

const LEVELS = ['debug', 'info', 'warn', 'error', 'fatal'];
const clip = (v, n) => (v == null ? null : String(v).slice(0, n));

/** Stores entries from one heartbeat. Returns how many were stored. */
async function store(recorder, events, dropped = 0) {
  const list = (Array.isArray(events) ? events : []).slice(0, 1000).filter((e) => e && LEVELS.includes(e.level) && e.message);
  if (dropped > 0) {
    list.push({
      at: new Date().toISOString(), level: 'warn',
      message: `${dropped} log entries were dropped on the node while the console was unreachable`, details: { dropped },
    });
  }
  if (!list.length) return 0;
  const cols = { at: [], level: [], message: [], call: [], session: [], details: [] };
  for (const e of list) {
    const at = new Date(e.at);
    cols.at.push(Number.isNaN(at.getTime()) ? new Date().toISOString() : at.toISOString());
    cols.level.push(e.level);
    cols.message.push(clip(e.message, 500));
    cols.call.push(clip(e.callId, 300));
    cols.session.push(clip(e.session, 100));
    let d = e.details && typeof e.details === 'object' ? e.details : {};
    if (JSON.stringify(d).length > 8000) d = { truncated: true };
    cols.details.push(JSON.stringify(d));
  }
  await db().query(
    `INSERT INTO node_events (at, recorder_id, node_name, role, level, message, call_id, session_key, details)
     SELECT a, $1, $2, $3, l, m, c, s, d::jsonb
     FROM unnest($4::timestamptz[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[]) AS x(a, l, m, c, s, d)`,
    [recorder.id, recorder.name, recorder.role, cols.at, cols.level, cols.message, cols.call, cols.session, cols.details],
  );
  return list.length;
}

/**
 * Search, newest first. Page backwards with `before` (an event id).
 * @param {{nodeId?, level?, q?, callId?, from?, to?, before?, limit?}} f
 */
async function search(f = {}) {
  const params = [];
  const p = (v) => { params.push(v); return `$${params.length}`; };
  const where = ['true'];
  if (f.nodeId) where.push(`recorder_id = ${p(Number(f.nodeId))}`);
  if (f.level && LEVELS.includes(f.level)) where.push(`level = ANY(${p(LEVELS.slice(LEVELS.indexOf(f.level)))})`);
  if (f.q) where.push(`(message ILIKE ${p(`%${f.q}%`)} OR details::text ILIKE $${params.length})`);
  if (f.callId) where.push(`(call_id = ${p(String(f.callId))} OR session_key = $${params.length} OR details::text LIKE ${p(`%${f.callId}%`)})`);
  if (f.from) where.push(`at >= ${p(new Date(f.from).toISOString())}`);
  if (f.to) where.push(`at <= ${p(new Date(f.to).toISOString())}`);
  if (f.before) where.push(`id < ${p(Number(f.before))}`);
  const limit = Math.min(Math.max(Number(f.limit) || 200, 1), 1000);
  const { rows } = await db().query(
    `SELECT id, at, received_at, recorder_id, node_name, role, level, message, call_id, session_key, details
     FROM node_events WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ${limit}`, params,
  );
  return rows;
}

async function purgeOlderThan(days) {
  const r = await db().query("DELETE FROM node_events WHERE at < now() - ($1 || ' days')::interval", [String(days)]);
  return r.rowCount;
}

module.exports = { store, search, purgeOlderThan, LEVELS };
