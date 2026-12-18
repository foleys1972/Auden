const fs = require('fs');
const path = require('path');
const { allowedOrgIdsForUser } = require('./org-scope');
const { getFfmpegPath } = require('../ffmpeg-path');

function storageRoot() {
  const config = require('config');
  const root = config.has('recordings.storagePath')
    ? config.get('recordings.storagePath')
    : path.join(__dirname, '..', '..', 'data', 'recordings');
  if (!fs.existsSync(root)) fs.mkdirSync(root, { recursive: true });
  return path.resolve(root);
}

function isUnderRoot(filePath, root) {
  const r = root.endsWith(path.sep) ? root : root + path.sep;
  const f = path.resolve(filePath);
  return f === root || f.startsWith(r);
}

function guessMime(filename) {
  const ext = path.extname(filename).toLowerCase();
  const map = {
    '.wav': 'audio/wav',
    '.mp3': 'audio/mpeg',
    '.ogg': 'audio/ogg',
    '.m4a': 'audio/mp4',
    '.flac': 'audio/flac',
    '.pcap': 'application/vnd.tcpdump.pcap',
    '.pcapng': 'application/vnd.tcpdump.pcap'
  };
  return map[ext] || 'application/octet-stream';
}

async function retentionUntilForOrg(pool, orgId, createdIso) {
  const { rows } = await pool.query('SELECT retention_days FROM orgs WHERE id = $1', [orgId]);
  const days = rows[0] ? rows[0].retention_days : 90;
  const d = new Date(createdIso);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString();
}

async function registerFile(pool, { orgId, absPath, callId, notes, durationMs, externalRef, createdAtIso }) {
  const root = storageRoot();
  const resolved = path.resolve(absPath);
  if (!fs.existsSync(resolved)) throw new Error('File not found');
  if (!isUnderRoot(resolved, root)) throw new Error('Path must be under recordings storage root');
  const st = fs.statSync(resolved);
  const filename = path.basename(resolved);
  const mime = guessMime(filename);
  let created;
  if (createdAtIso != null && String(createdAtIso).trim()) {
    const t = new Date(createdAtIso).getTime();
    created = Number.isFinite(t) ? new Date(t).toISOString() : new Date(st.mtimeMs || st.birthtimeMs).toISOString();
  } else {
    created = new Date(st.mtimeMs || st.birthtimeMs).toISOString();
  }
  const retUntil = await retentionUntilForOrg(pool, orgId, created);
  const { rows } = await pool.query(
    `INSERT INTO recordings (org_id, call_id, external_ref, filename, storage_path, mime_type, size_bytes, duration_ms, created_at, retention_until, notes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz, $10::timestamptz, $11)
     RETURNING id`,
    [
      orgId,
      callId || null,
      externalRef != null && externalRef !== '' ? String(externalRef) : null,
      filename,
      resolved,
      mime,
      st.size,
      durationMs != null && Number.isFinite(Number(durationMs)) ? Math.round(Number(durationMs)) : null,
      created,
      retUntil,
      notes || null
    ]
  );
  return rows[0].id;
}

async function search(pool, user, { q, orgId, from, to, limit, offset }) {
  const allowed = await allowedOrgIdsForUser(pool, user);
  let orgFilter = allowed;
  if (orgId != null && orgId !== '') {
    const oid = Number(orgId);
    if (!allowed.includes(oid)) return { rows: [], total: 0 };
    orgFilter = [oid];
  }
  const params = [orgFilter];
  let idx = 2;
  let where = 'r.org_id = ANY($1::bigint[])';
  if (q) {
    const like = `%${q}%`;
    where += ` AND (r.call_id ILIKE $${idx} OR r.filename ILIKE $${idx + 1} OR COALESCE(r.notes,'') ILIKE $${idx + 2} OR COALESCE(r.external_ref,'') ILIKE $${idx + 3})`;
    params.push(like, like, like, like);
    idx += 4;
  }
  if (from) {
    where += ` AND r.created_at >= $${idx}::timestamptz`;
    params.push(from);
    idx++;
  }
  if (to) {
    where += ` AND r.created_at <= $${idx}::timestamptz`;
    params.push(to);
    idx++;
  }
  const countSql = `SELECT COUNT(*)::bigint AS c FROM recordings r JOIN orgs o ON o.id = r.org_id WHERE ${where}`;
  const countRes = await pool.query(countSql, params);
  const total = Number(countRes.rows[0].c);
  const lim = Math.min(Number(limit) || 50, 200);
  const off = Number(offset) || 0;
  const dataSql = `SELECT r.*, o.name AS org_name FROM recordings r JOIN orgs o ON o.id = r.org_id WHERE ${where} ORDER BY r.created_at DESC LIMIT $${idx} OFFSET $${idx + 1}`;
  const dataParams = [...params, lim, off];
  const { rows } = await pool.query(dataSql, dataParams);
  return { rows, total };
}

async function getById(pool, user, id) {
  const { rows } = await pool.query(
    'SELECT r.*, o.name AS org_name FROM recordings r JOIN orgs o ON o.id = r.org_id WHERE r.id = $1',
    [id]
  );
  const row = rows[0];
  if (!row) return null;
  const allowed = await allowedOrgIdsForUser(pool, user);
  if (!allowed.includes(Number(row.org_id))) return null;
  return row;
}

async function setLegalHold(pool, user, id, on) {
  const { rows } = await pool.query('SELECT * FROM recordings WHERE id = $1', [id]);
  const row = rows[0];
  if (!row) return { ok: false, error: 'Not found' };
  const allowed = await allowedOrgIdsForUser(pool, user);
  if (!allowed.includes(Number(row.org_id))) return { ok: false, error: 'Forbidden' };
  await pool.query('UPDATE recordings SET legal_hold = $1 WHERE id = $2', [!!on, id]);
  return { ok: true };
}

async function deleteExpired(pool, logger) {
  const now = new Date().toISOString();
  const { rows } = await pool.query(
    `SELECT id, storage_path FROM recordings
     WHERE legal_hold = FALSE AND retention_until IS NOT NULL AND retention_until < $1::timestamptz`,
    [now]
  );
  let n = 0;
  for (const r of rows) {
    try {
      if (fs.existsSync(r.storage_path)) fs.unlinkSync(r.storage_path);
    } catch (e) {
      logger.warn(e, `failed to delete file ${r.storage_path}`);
    }
    await pool.query('DELETE FROM recordings WHERE id = $1', [r.id]);
    n++;
  }
  if (n) logger.info({ deleted: n }, 'retention cleanup');
  return n;
}

module.exports = {
  storageRoot,
  guessMime,
  registerFile,
  search,
  getById,
  setLegalHold,
  deleteExpired,
  isUnderRoot,
  retentionUntilForOrg,
  getFfmpegPath
};
