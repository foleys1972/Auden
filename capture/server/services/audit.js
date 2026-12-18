'use strict';
/**
 * Append-only, hash-chained audit trail.
 * hash = SHA-256(prev_hash | at | user_id | username | ip | action | target_type | target_id | details)
 * Rows are written under a transaction-scoped advisory lock so the chain is strictly linear.
 */
const crypto = require('crypto');
const { db, tx } = require('../db');

const GENESIS = '0'.repeat(64);
const LOCK_KEY = 7240101;

/** JSON with sorted keys, so the same details always hash the same after a JSONB round trip. */
function stable(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v === undefined ? null : v);
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
}

function computeHash(prevHash, row) {
  const parts = [
    prevHash,
    new Date(row.at).toISOString(),
    row.user_id == null ? '' : String(row.user_id),
    row.username,
    row.ip || '',
    row.action,
    row.target_type || '',
    row.target_id == null ? '' : String(row.target_id),
    stable(row.details || {}),
  ];
  return crypto.createHash('sha256').update(parts.join('|')).digest('hex');
}

/**
 * @param {object} e
 * @param {{id:number, username:string}|null} e.user   null = system
 * @param {string} [e.ip]
 * @param {string} e.action       e.g. "recording.replay"
 * @param {string} [e.targetType] @param {string|number} [e.targetId]
 * @param {object} [e.details]
 * @param {import('pg').PoolClient} [client]  pass to join an existing transaction
 */
async function record(e, client) {
  const write = async (c) => {
    await c.query('SELECT pg_advisory_xact_lock($1)', [LOCK_KEY]);
    const { rows } = await c.query('SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1');
    const prev = rows[0] ? rows[0].hash : GENESIS;
    const row = {
      at: new Date().toISOString(),
      user_id: e.user ? e.user.id : null,
      username: e.user ? e.user.username : 'system',
      ip: e.ip || null,
      action: e.action,
      target_type: e.targetType || null,
      target_id: e.targetId == null ? null : String(e.targetId),
      details: JSON.parse(JSON.stringify(e.details || {})),
    };
    const hash = computeHash(prev, row);
    await c.query(
      `INSERT INTO audit_log (at, user_id, username, ip, action, target_type, target_id, details, prev_hash, hash)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [row.at, row.user_id, row.username, row.ip, row.action, row.target_type, row.target_id, row.details, prev, hash],
    );
  };
  if (client) return write(client);
  return tx(write);
}

/** Walks the whole chain; returns the first broken row, if any. */
async function verify() {
  let prev = GENESIS;
  let lastId = 0;
  let checked = 0;
  for (;;) {
    const { rows } = await db().query(
      'SELECT * FROM audit_log WHERE id > $1 ORDER BY id LIMIT 5000', [lastId],
    );
    if (!rows.length) break;
    for (const r of rows) {
      if (r.prev_hash !== prev) return { ok: false, checked, brokenAt: r.id, problem: 'previous-hash link does not match' };
      if (computeHash(prev, r) !== r.hash) return { ok: false, checked, brokenAt: r.id, problem: 'row contents do not match its hash' };
      prev = r.hash;
      lastId = r.id;
      checked++;
    }
  }
  return { ok: true, checked, head: prev };
}

module.exports = { record, verify, computeHash, stable, GENESIS };
