'use strict';
/**
 * Join requests from the SIPRec Node app. A new server asks to join; an admin approves it in the console (which
 * registers the node), and the app collects its token with the secret only it holds. Requests nobody decides
 * expire after a day; an approved token nobody collects is dropped after a week (rotate the node's token then).
 */
const crypto = require('crypto');
const { db } = require('../db');
const secrets = require('./secrets');
const audit = require('./audit');
const { HttpError } = require('../http');

const PENDING_HOURS = 24;
const COLLECT_DAYS = 7;
const MAX_PENDING = 50;          // across the console
const MAX_PENDING_PER_IP = 5;    // from one address

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I
const newCode = () => {
  const b = crypto.randomBytes(6);
  const c = [...b].map((x) => CODE_CHARS[x % CODE_CHARS.length]).join('');
  return `${c.slice(0, 3)}-${c.slice(3)}`;
};
const ipv4 = (v) => /^(\d{1,3}\.){3}\d{1,3}$/.test(v) && v.split('.').every((o) => Number(o) <= 255);

async function expire() {
  await db().query(`UPDATE node_join_requests SET status = 'cancelled', reason = 'expired: nobody approved it within ${PENDING_HOURS} hours', decided_at = now()
                    WHERE status = 'pending' AND requested_at < now() - interval '${PENDING_HOURS} hours'`);
  await db().query(`UPDATE node_join_requests SET sealed_token = NULL
                    WHERE status = 'approved' AND sealed_token IS NOT NULL AND decided_at < now() - interval '${COLLECT_DAYS} days'`);
}

/** A new request. @returns {{id, secret, code}} — the secret is given only here. */
async function request(b, sourceIp) {
  // Auden Review and Auden Transcription builds that still ask with their old role join as Auden Oversight
  const role = ['transcriber', 'reviewer'].includes(String(b.role)) ? 'oversight' : String(b.role || '');
  if (!['logger', 'router', 'importer', 'oversight'].includes(role)) throw new HttpError(400, 'role must be logger, router, importer or oversight');
  const name = String(b.name || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(name)) throw new HttpError(400, 'name: lower-case letters, digits and dashes');
  const hostname = /^[A-Za-z0-9._-]{1,100}$/.test(String(b.hostname || '')) ? String(b.hostname) : null;
  const advertiseIp = ipv4(String(b.advertiseIp || '')) ? String(b.advertiseIp) : null;
  const localIps = (Array.isArray(b.localIps) ? b.localIps : []).map(String).filter(ipv4).slice(0, 8);
  const version = String(b.version || '').slice(0, 40) || null;
  await expire();
  const { rows: [n] } = await db().query(
    "SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE source_ip = $1)::int AS mine FROM node_join_requests WHERE status = 'pending'", [sourceIp],
  );
  if (n.total >= MAX_PENDING || n.mine >= MAX_PENDING_PER_IP) throw new HttpError(429, 'Too many join requests are waiting. Ask an admin to approve or reject them first.');
  const secret = crypto.randomBytes(32).toString('base64url');
  const code = newCode();
  const { rows: [row] } = await db().query(
    `INSERT INTO node_join_requests (role, name, hostname, advertise_ip, local_ips, source_ip, app_version, code, secret_hash)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`, [role, name, hostname, advertiseIp, localIps, sourceIp, version, code, sha256(secret)],
  );
  await audit.record({ ip: sourceIp, action: 'recorder.join-requested', targetType: 'join_request', targetId: row.id, details: { role, name, hostname, advertiseIp, code } });
  return { id: row.id, secret, code };
}

/** The request this secret belongs to (constant-time check). */
async function bySecret(joinId, secret) {
  const { rows: [j] } = await db().query('SELECT * FROM node_join_requests WHERE id = $1', [joinId]);
  const ok = j && typeof secret === 'string' && secret.length > 20
    && crypto.timingSafeEqual(Buffer.from(sha256(secret), 'hex'), Buffer.from(j.secret_hash, 'hex'));
  if (!ok) throw new HttpError(404, 'Join request not found');
  return j;
}

/** What the app sees when it polls. When approved, the token is handed over once and then removed. */
async function poll(joinId, secret, sourceIp) {
  await expire();
  const j = await bySecret(joinId, secret);
  if (j.status === 'approved') {
    if (!j.sealed_token) return { status: 'approved', expired: true, message: 'Approved, but not collected within a week. Rotate the node’s token in the console and paste it in the app.' };
    const { rows: [taken] } = await db().query(
      "UPDATE node_join_requests SET status = 'collected', sealed_token = NULL, collected_at = now() WHERE id = $1 AND status = 'approved' AND sealed_token IS NOT NULL RETURNING recorder_id",
      [j.id],
    );
    if (!taken) throw new HttpError(409, 'The token was already collected');
    const { rows: [rec] } = await db().query('SELECT id, name, role FROM recorders WHERE id = $1', [j.recorder_id]);
    await audit.record({ ip: sourceIp, action: 'recorder.join-collected', targetType: 'recorder', targetId: j.recorder_id, details: { joinRequest: j.id, name: rec && rec.name } });
    return { status: 'collected', token: secrets.open(j.sealed_token).token, recorder: rec };
  }
  return { status: j.status, code: j.code, reason: j.reason || undefined };
}

async function cancel(joinId, secret) {
  const j = await bySecret(joinId, secret);
  if (j.status !== 'pending') throw new HttpError(409, `This request was already ${j.status}`);
  await db().query("UPDATE node_join_requests SET status = 'cancelled', reason = 'cancelled in the app', decided_at = now() WHERE id = $1", [j.id]);
}

const pendingCount = async () => {
  const { rows: [n] } = await db().query(`SELECT COUNT(*)::int AS n FROM node_join_requests WHERE status = 'pending' AND requested_at > now() - interval '${PENDING_HOURS} hours'`);
  return n.n;
};

module.exports = { request, poll, cancel, expire, pendingCount };
