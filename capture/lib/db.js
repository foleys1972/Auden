const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');

let _pool;

function dataDir() {
  const config = require('config');
  const d = config.has('recordings.dataDir')
    ? config.get('recordings.dataDir')
    : path.join(__dirname, '..', 'data');
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
  return d;
}

function isAuthFailure(err) {
  if (!err) return false;
  if (err.code === '28P01') return true;
  return /password authentication failed/i.test(String(err.message || ''));
}

function connectionOptions() {
  if (process.env.DATABASE_URL) {
    return { connectionString: process.env.DATABASE_URL };
  }
  const config = require('config');
  if (config.has('postgres')) {
    const p = config.get('postgres');
    if (p.connectionString) return { connectionString: p.connectionString };
    return {
      host: p.host || '127.0.0.1',
      port: Number(p.port) || 5433,
      database: p.database || 'siprec',
      user: p.user || 'siprec',
      password: p.password || '',
      max: Number(p.max) || 20,
      idleTimeoutMillis: Number(p.idleTimeoutMillis) || 30000,
      connectionTimeoutMillis: Number(p.connectionTimeoutMillis) || 10000
    };
  }
  return {
    connectionString: 'postgresql://siprec:siprec@127.0.0.1:5433/siprec'
  };
}

async function migrate(client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY NOT NULL
    );
  `);
  const { rows } = await client.query('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations');
  let v = Number(rows[0].v) || 0;
  if (v < 1) {
    await client.query(`
      CREATE TABLE orgs (
        id BIGSERIAL PRIMARY KEY,
        parent_id BIGINT REFERENCES orgs(id) ON DELETE RESTRICT,
        name TEXT NOT NULL,
        retention_days INTEGER NOT NULL DEFAULT 90,
        created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE UNIQUE INDEX idx_orgs_name ON orgs(name);

      CREATE TABLE users (
        id BIGSERIAL PRIMARY KEY,
        org_id BIGINT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
        email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('super_admin','org_admin','auditor','viewer')),
        created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE recordings (
        id BIGSERIAL PRIMARY KEY,
        org_id BIGINT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
        call_id TEXT,
        external_ref TEXT,
        filename TEXT NOT NULL,
        storage_path TEXT NOT NULL,
        mime_type TEXT,
        size_bytes BIGINT,
        duration_ms BIGINT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
        legal_hold BOOLEAN NOT NULL DEFAULT FALSE,
        retention_until TIMESTAMPTZ,
        notes TEXT
      );

      CREATE INDEX idx_rec_org_created ON recordings (org_id, created_at DESC);
      CREATE INDEX idx_rec_created ON recordings (created_at DESC);
      CREATE INDEX idx_rec_call ON recordings (call_id) WHERE call_id IS NOT NULL;

      INSERT INTO schema_migrations (version) VALUES (1);
    `);
    v = 1;
  }
}

async function bootstrap(client, logger) {
  const { rows } = await client.query('SELECT COUNT(*)::int AS c FROM users');
  if (rows[0].c > 0) return;

  const pwd = process.env.SIPREC_BOOTSTRAP_PASSWORD || 'changeme';
  const hash = bcrypt.hashSync(pwd, 12);
  const org = await client.query(
    'INSERT INTO orgs (parent_id, name, retention_days) VALUES (NULL, $1, 365) RETURNING id',
    ['Root']
  );
  const orgId = org.rows[0].id;
  await client.query(
    'INSERT INTO users (org_id, email, password_hash, role) VALUES ($1, $2, $3, $4)',
    [orgId, 'admin@local', hash, 'super_admin']
  );
  logger.warn(
    {
      email: 'admin@local',
      password: pwd === 'changeme' ? 'changeme (change immediately)' : '(from SIPREC_BOOTSTRAP_PASSWORD)'
    },
    'SIPREC bootstrap admin user created'
  );
}

async function open(logger) {
  if (_pool) return _pool;
  const opts = connectionOptions();
  _pool = new Pool(opts);
  _pool.on('error', (err) => {
    logger.error(err, 'PostgreSQL pool error');
  });

  let client;
  let lastErr;
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      client = await _pool.connect();
      break;
    } catch (e) {
      lastErr = e;
      if (isAuthFailure(e)) {
        logger.error(
          { err: e.message },
          'PostgreSQL password rejected (no point retrying). Fix: (1) Match credentials in config/local.json "postgres.connectionString" or DATABASE_URL to your server. ' +
            '(2) Docker: if the DB volume was created with a different password, run "docker compose down", "docker volume rm siprec_siprec_pgdata" (data loss), then "docker compose up -d postgres". ' +
            '(3) On Windows, another PostgreSQL often owns port 5432; this project maps Docker Postgres to host 5433 — use postgres.connectionString port 5433 (see config/default.json).'
        );
        await _pool.end();
        _pool = null;
        throw e;
      }
      if (attempt < 29) {
        logger.warn({ err: e.message }, `PostgreSQL connect attempt ${attempt + 1}/30`);
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  }
  if (!client) {
    await _pool.end();
    _pool = null;
    throw lastErr;
  }

  try {
    await client.query('BEGIN');
    await migrate(client);
    await bootstrap(client, logger);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    client.release();
    await _pool.end();
    _pool = null;
    throw e;
  }
  client.release();

  logger.info('PostgreSQL connected');
  return _pool;
}

function getPool() {
  if (!_pool) throw new Error('Database not initialized');
  return _pool;
}

module.exports = { open, getPool, getDb: getPool, dataDir };
