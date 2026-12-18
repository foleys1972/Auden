'use strict';
/**
 * PostgreSQL pool + forward-only SQL migrations (server/migrations/NNN_name.sql).
 */
const fs = require('fs');
const path = require('path');
const { Pool, types } = require('pg');

// return BIGINT (int8) and COUNT(*) as JS numbers — ids and byte counts stay well below 2^53
types.setTypeParser(20, (v) => (v === null ? null : Number(v)));

let pool = null;

function connectionString() {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const cs = require('./config').get('postgres.connectionString');
  if (cs) return cs;
  throw new Error('No database configured: run scripts\\setup-db.ps1 (writes config/local.json) or set DATABASE_URL');
}

async function migrate(log) {
  const client = await pool.connect();
  try {
    await client.query(`CREATE TABLE IF NOT EXISTS console_migrations (
      name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
    const { rows } = await client.query('SELECT name FROM console_migrations');
    const applied = new Set(rows.map((r) => r.name));
    const dir = require('./paths').app('server', 'migrations');
    const files = fs.readdirSync(dir).filter((f) => /^\d+_.+\.sql$/.test(f)).sort();
    for (const f of files) {
      if (applied.has(f)) continue;
      const sql = fs.readFileSync(path.join(dir, f), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO console_migrations (name) VALUES ($1)', [f]);
        await client.query('COMMIT');
        log.info(`database migration applied: ${f}`);
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`migration ${f} failed: ${err.message}`);
      }
    }
  } finally {
    client.release();
  }
}

/**
 * The database's own retention floor (migration 018) follows the config file: 5 years (MiFID II), or 1 day on a test
 * system (server/test-system.js, the same check settings.js uses). Without this a test system set to
 * 1-day retention could not archive a single call. NOT VALID: rows already stored are not re-checked, new ones are.
 */
async function retentionFloor(log) {
  const days = require('./test-system').isTestSystem() ? 1 : 1825;
  const { rows } = await pool.query(`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
    WHERE conname = 'recordings_retention_floor' AND conrelid = 'recordings'::regclass`);
  if (rows.length && rows[0].def.includes(`>= ${days})`)) return; // CHECK ((retention_days >= N))
  await pool.query(`ALTER TABLE recordings DROP CONSTRAINT IF EXISTS recordings_retention_floor;
    ALTER TABLE recordings ADD CONSTRAINT recordings_retention_floor CHECK (retention_days >= ${days}) NOT VALID`);
  log.warn(`recording retention floor set to ${days} day(s)${days === 1 ? ' (test system)' : ''}`);
}

async function initializeLegacySources(log) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('LOCK TABLE source_admission_legacy IN EXCLUSIVE MODE');
    const { rows } = await client.query('SELECT group_id, integration_id, endpoint_id, address FROM source_admission_legacy WHERE resolved IS NULL');
    const { resolveAddresses } = require('./services/topology');
    for (const row of rows) {
      const addresses = await resolveAddresses([row.address], log);
      if (!addresses.length) log.warn({ endpoint: row.endpoint_id }, 'legacy source did not resolve during admission bootstrap; it will require logger acknowledgement');
      await client.query(
        'UPDATE source_admission_legacy SET resolved = $4 WHERE group_id = $1 AND integration_id = $2 AND endpoint_id = $3',
        [row.group_id, row.integration_id, row.endpoint_id, addresses],
      );
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw new Error(`source admission bootstrap failed: ${err.message}`);
  } finally {
    client.release();
  }
}

async function open(log) {
  if (pool) return pool;
  // every connection runs in UTC (stored times are UTC instants; dates worked out in SQL are UTC days)
  pool = new Pool({ connectionString: connectionString(), max: 20, idleTimeoutMillis: 30000, options: '-c TimeZone=UTC' });
  pool.on('error', (err) => log.error({ err }, 'PostgreSQL pool error'));
  await pool.query('SELECT 1');
  await migrate(log);
  await initializeLegacySources(log);
  await retentionFloor(log);
  return pool;
}

function db() {
  if (!pool) throw new Error('database not open');
  return pool;
}

/** Runs fn(client) inside a transaction. */
async function tx(fn) {
  const client = await db().connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function close() {
  if (pool) { await pool.end(); pool = null; }
}

module.exports = { open, db, tx, close };
