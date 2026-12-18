'use strict';
/**
 * Evidence seals: signed proof that a recording's files were what they are now when the seal was made.
 *
 * Every few minutes the console takes the recordings archived (or added to) since the last seal and builds a Merkle
 * tree of them (RFC 6962, as Certificate Transparency logs do). A recording's leaf is the hash of its uuid, its
 * manifest hash and the hash of each of its files. The seal is the tree's root, the head of the audit chain at
 * that moment and the hash of the previous seal, signed with the console's Ed25519 sealing key.
 *
 * What that gives:
 *   - one recording can be proved to be in a seal with a short proof (about 16 hashes for 50,000 recordings),
 *     checked with nothing but the seal and the public key: evidence exports carry both and a verifier script;
 *   - seals are chained, so one cannot be removed or replaced without re-signing every later one;
 *   - each seal fixes the audit chain's head, so the audit log cannot be rewritten behind it.
 * What it relies on: someone who controls this server holds the sealing key too. The protection against that is
 * what leaves the server: every seal is written to the audit trail (forwarded to the SIEM, where forwarding is
 * set up) and to the archive store (write-once on an S3 Object Lock store), and the public key's fingerprint
 * should be kept by someone outside the team that runs the console.
 *
 * The key is data/console-seal.key (or CONSOLE_SEAL_KEY, a PEM private key). Back it up with the database.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { db, tx } = require('../db');
const audit = require('./audit');
const store = require('./archive-store');
const paths = require('../paths');

const GENESIS = '0'.repeat(64);
const LOCK_KEY = 7240102;
const BATCH = 50000;                 // recordings per seal
const EVERY_MS = 10 * 60 * 1000;     // a pass every 10 minutes
const IDLE_MS = 60 * 60 * 1000;      // with nothing new to seal, the audit head is still sealed hourly

/* ------------------------------------------------------------------ Merkle tree (RFC 6962 §2.1) */

const sha = (...parts) => { const h = crypto.createHash('sha256'); for (const p of parts) h.update(p); return h.digest(); };
const LEAF = Buffer.from([0]);
const NODE = Buffer.from([1]);

/** What a recording's leaf is made from: its uuid, manifest hash and each file's archive key and hash, in key order. */
function leafData(rec) {
  const files = [...rec.files].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return ['siprec-leaf-v1', rec.uuid, rec.manifestSha256, ...files.map((f) => `${f.key} ${f.sha256}`)].join('\n');
}
/** @returns {string} leaf hash, hex */
const leafHash = (rec) => sha(LEAF, Buffer.from(leafData(rec), 'utf8')).toString('hex');

function rootOf(leaves, from = 0, to = leaves.length) {
  const n = to - from;
  if (n === 0) return sha(Buffer.alloc(0));
  if (n === 1) return leaves[from];
  let k = 1;
  while (k * 2 < n) k *= 2;
  return sha(NODE, rootOf(leaves, from, from + k), rootOf(leaves, from + k, to));
}
/** @param {string[]} leavesHex @returns {string} root, hex */
const merkleRoot = (leavesHex) => rootOf(leavesHex.map((h) => Buffer.from(h, 'hex'))).toString('hex');

/** The hashes that take leaf `m` up to the root: [{ side: 'L'|'R', hash }], side being where the sibling sits. */
function merkleProof(leavesHex, m) {
  const leaves = leavesHex.map((h) => Buffer.from(h, 'hex'));
  const walk = (from, to, i) => {
    const n = to - from;
    if (n <= 1) return [];
    let k = 1;
    while (k * 2 < n) k *= 2;
    return i < k
      ? [...walk(from, from + k, i), { side: 'R', hash: rootOf(leaves, from + k, to).toString('hex') }]
      : [...walk(from + k, to, i - k), { side: 'L', hash: rootOf(leaves, from, from + k).toString('hex') }];
  };
  return walk(0, leaves.length, m);
}

/** @returns {string} the root a leaf and its proof lead to, hex */
function rootFromProof(leafHex, proof) {
  let h = Buffer.from(leafHex, 'hex');
  for (const p of proof) h = p.side === 'R' ? sha(NODE, h, Buffer.from(p.hash, 'hex')) : sha(NODE, Buffer.from(p.hash, 'hex'), h);
  return h.toString('hex');
}

/* ------------------------------------------------------------------ the sealing key */

let cached = null;
/** @returns {{privateKey:crypto.KeyObject, publicKey:crypto.KeyObject, publicPem:string, keyId:string}} */
function key() {
  if (cached) return cached;
  let pem = process.env.CONSOLE_SEAL_KEY || null;
  if (!pem) {
    const file = path.join(paths.dataDir(), 'console-seal.key');
    if (!fs.existsSync(file)) {
      const { privateKey } = crypto.generateKeyPairSync('ed25519');
      fs.writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
    }
    pem = fs.readFileSync(file, 'utf8');
  }
  const privateKey = crypto.createPrivateKey(pem);
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('the sealing key must be an Ed25519 private key (PEM)');
  const publicKey = crypto.createPublicKey(privateKey);
  cached = { privateKey, publicKey, publicPem: publicKey.export({ type: 'spki', format: 'pem' }), keyId: keyIdOf(publicKey) };
  if (!process.env.CONSOLE_SEAL_KEY) {
    const pub = path.join(paths.dataDir(), 'console-seal.pub');
    if (!fs.existsSync(pub)) fs.writeFileSync(pub, cached.publicPem); // the part to hand to whoever checks seals
  }
  return cached;
}
/** A key's fingerprint: SHA-256 of its public key (DER), hex. */
const keyIdOf = (publicKey) => crypto.createHash('sha256')
  .update((typeof publicKey === 'string' ? crypto.createPublicKey(publicKey) : publicKey).export({ type: 'spki', format: 'der' })).digest('hex');

/** For tests: seal with another key. */
function useKey(privateKey) {
  if (!privateKey) { cached = null; return; } // back to the console's own key
  const publicKey = crypto.createPublicKey(privateKey);
  cached = { privateKey, publicKey, publicPem: publicKey.export({ type: 'spki', format: 'pem' }), keyId: keyIdOf(publicKey) };
}

const payloadBytes = (payload) => Buffer.from(audit.stable(payload), 'utf8');
const payloadHash = (payload) => crypto.createHash('sha256').update(payloadBytes(payload)).digest('hex');
const sign = (payload) => crypto.sign(null, payloadBytes(payload), key().privateKey).toString('base64');
/** @returns {boolean} the signature is this key's signature of this payload */
function signatureOk(payload, signature, publicPem) {
  try { return crypto.verify(null, payloadBytes(payload), crypto.createPublicKey(publicPem), Buffer.from(signature, 'base64')); } catch { return false; }
}

/* ------------------------------------------------------------------ sealing */

/** A recording as its leaf sees it now. */
async function leafInputs(c, ids) {
  if (!ids.length) return new Map();
  const [{ rows: recs }, { rows: files }] = await Promise.all([
    c.query('SELECT id, uuid, manifest_sha256, archive_key FROM recordings WHERE id = ANY($1::bigint[])', [ids]),
    c.query('SELECT recording_id, file_key, sha256 FROM recording_streams WHERE recording_id = ANY($1::bigint[])', [ids]),
  ]);
  const out = new Map(recs.map((r) => [r.id, { id: r.id, uuid: r.uuid, manifestSha256: r.manifest_sha256, archiveKey: r.archive_key, files: [] }]));
  for (const f of files) out.get(f.recording_id).files.push({ key: f.file_key, sha256: f.sha256 });
  return out;
}

/**
 * One seal, if there is something to seal: recordings waiting (up to `limit`), or an audit chain that has moved on
 * for an hour with nothing else to seal.
 * @returns {Promise<{seq:number, hash:string, count:number}|null>}
 */
async function sealOnce({ limit = BATCH, force = false } = {}) {
  const k = key();
  const made = await tx(async (c) => {
    await c.query('SELECT pg_advisory_xact_lock($1)', [LOCK_KEY]); // one sealer at a time: seq has no gaps
    const { rows: due } = await c.query(
      'SELECT id FROM recordings WHERE seal_pending AND manifest_sha256 IS NOT NULL ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED', [limit],
    );
    const { rows: [last] } = await c.query('SELECT seq, hash, at, payload FROM evidence_seals ORDER BY seq DESC LIMIT 1');
    const { rows: [head] } = await c.query('SELECT id, hash FROM audit_log ORDER BY id DESC LIMIT 1');
    if (!due.length && !force) {
      const auditMoved = head && (!last || head.id > Number(last.payload.auditId));
      if (!auditMoved || (last && Date.now() - new Date(last.at).getTime() < IDLE_MS)) return null;
    }
    const ids = due.map((r) => r.id);
    const inputs = await leafInputs(c, ids);
    const leaves = ids.map((id) => leafHash(inputs.get(id)));
    const at = new Date().toISOString();
    const payload = {
      v: 1, seq: last ? Number(last.seq) + 1 : 1, at, prevSealHash: last ? last.hash : GENESIS,
      count: leaves.length, merkleRoot: merkleRoot(leaves),
      auditId: head ? Number(head.id) : 0, auditHash: head ? head.hash : GENESIS, keyId: k.keyId,
    };
    const hash = payloadHash(payload);
    const signature = sign(payload);
    await c.query('INSERT INTO evidence_seal_keys (key_id, public_pem) VALUES ($1,$2) ON CONFLICT DO NOTHING', [k.keyId, k.publicPem]);
    await c.query('INSERT INTO evidence_seals (seq, at, payload, hash, signature, key_id) VALUES ($1,$2,$3,$4,$5,$6)', [payload.seq, at, payload, hash, signature, k.keyId]);
    if (ids.length) {
      await c.query(
        `INSERT INTO evidence_seal_items (seal_seq, position, recording_id, leaf)
         SELECT $1, t.ord - 1, t.id, t.leaf FROM unnest($2::bigint[], $3::text[]) WITH ORDINALITY AS t(id, leaf, ord)`, [payload.seq, ids, leaves],
      );
      await c.query('UPDATE recordings SET seal_pending = false WHERE id = ANY($1::bigint[])', [ids]);
    }
    // the audit trail (and so the SIEM, where forwarding is set up) holds every seal's hash: a copy outside this database
    await audit.record({ user: null, action: 'evidence.sealed', targetType: 'seal', targetId: payload.seq,
      details: { hash, merkleRoot: payload.merkleRoot, recordings: payload.count, auditId: payload.auditId, keyId: k.keyId } }, c);
    return { payload, hash, signature };
  });
  if (!made) return null;
  await storeCopies().catch(() => {}); // retried on the next pass
  return { seq: made.payload.seq, hash: made.hash, count: made.payload.count };
}

/** Writes seals not yet in the archive store to it (evidence-seals/<seq>.json): write-once on a WORM store. */
async function storeCopies() {
  const { rows } = await db().query('SELECT seq, payload, hash, signature FROM evidence_seals WHERE stored_at IS NULL ORDER BY seq LIMIT 200');
  for (const s of rows) {
    const k = `evidence-seals/${String(s.seq).padStart(10, '0')}.json`;
    if (!(await store.exists(k))) await store.putBuffer(k, Buffer.from(JSON.stringify({ payload: s.payload, hash: s.hash, signature: s.signature }, null, 2)));
    await db().query('UPDATE evidence_seals SET stored_at = now() WHERE seq = $1', [s.seq]);
  }
  return rows.length;
}

/** Seals until nothing is waiting (the backlog after the migration, or a busy spell). @returns number of seals made */
async function runOnce(log, { maxSeals = 20 } = {}) {
  let n = 0;
  for (; n < maxSeals; n++) {
    const s = await sealOnce();
    if (!s) break;
    if (log) log.info({ seal: s.seq, recordings: s.count }, 'evidence seal signed');
    if (s.count < BATCH) { n++; break; }
  }
  await storeCopies().catch((err) => { if (log) log.warn({ err: err.message }, 'evidence seal could not be copied to the archive store — will retry'); });
  return n;
}

let running = null;
function start(log) {
  const pass = () => {
    if (running) return;
    running = runOnce(log).catch((err) => log.error({ err: err.message }, 'evidence sealing failed')).finally(() => { running = null; });
  };
  setTimeout(pass, 60 * 1000).unref();
  setInterval(pass, EVERY_MS).unref();
  try { log.info(`evidence sealing key ${key().keyId.slice(0, 16)}… (keep a copy of data/console-seal.pub outside this server)`); } catch (err) { log.error({ err: err.message }, 'evidence sealing key not usable — recordings are not being sealed'); }
}

/* ------------------------------------------------------------------ checking */

/** How sealing stands, for the archive page and alerts. */
async function status() {
  const [{ rows: [p] }, { rows: [l] }, { rows: [n] }] = await Promise.all([
    db().query('SELECT COUNT(*)::int AS pending, MIN(archived_at) AS oldest FROM recordings WHERE seal_pending AND manifest_sha256 IS NOT NULL'),
    db().query('SELECT seq, at, hash, payload FROM evidence_seals ORDER BY seq DESC LIMIT 1'),
    db().query('SELECT COUNT(*)::int AS seals, COUNT(*) FILTER (WHERE stored_at IS NULL)::int AS not_stored FROM evidence_seals'),
  ]);
  let keyId = null;
  try { keyId = key().keyId; } catch { /* reported by start() */ }
  return { pending: p.pending, oldestPending: p.oldest, seals: n.seals, notStored: n.not_stored, keyId,
    last: l ? { seq: Number(l.seq), at: l.at, hash: l.hash, recordings: l.payload.count } : null };
}

/**
 * Walks every seal: its number follows the last, it names the last one's hash, its hash and signature match what
 * it says, its tree's root is the root of its stored leaves, and the audit entry it fixed still has that hash.
 * @returns {Promise<{ok:boolean, checked:number, head?:string, brokenAt?:number, problem?:string}>}
 */
async function verifyChain() {
  const { rows: keys } = await db().query('SELECT key_id, public_pem FROM evidence_seal_keys');
  const pems = new Map(keys.map((k) => [k.key_id, k.public_pem]));
  let prev = GENESIS;
  let seq = 0;
  let checked = 0;
  for (;;) {
    const { rows } = await db().query('SELECT seq, payload, hash, signature, key_id FROM evidence_seals WHERE seq > $1 ORDER BY seq LIMIT 200', [seq]);
    if (!rows.length) break;
    for (const s of rows) {
      const bad = (problem) => ({ ok: false, checked, brokenAt: Number(s.seq), problem });
      if (Number(s.seq) !== seq + 1 || Number(s.payload.seq) !== Number(s.seq)) return bad('a seal is missing before this one');
      if (s.payload.prevSealHash !== prev) return bad('does not name the previous seal\'s hash');
      if (payloadHash(s.payload) !== s.hash) return bad('contents do not match its hash');
      if (!pems.has(s.payload.keyId) || keyIdOf(pems.get(s.payload.keyId)) !== s.payload.keyId) return bad('signed with a key that is not on record');
      if (!signatureOk(s.payload, s.signature, pems.get(s.payload.keyId))) return bad('signature is not valid');
      const { rows: items } = await db().query('SELECT leaf FROM evidence_seal_items WHERE seal_seq = $1 ORDER BY position', [s.seq]);
      if (items.length !== Number(s.payload.count) || merkleRoot(items.map((i) => i.leaf)) !== s.payload.merkleRoot) return bad('its list of recordings does not match its signed root');
      if (Number(s.payload.auditId) > 0) {
        const { rows: [a] } = await db().query('SELECT hash FROM audit_log WHERE id = $1', [s.payload.auditId]);
        if (!a || a.hash !== s.payload.auditHash) return bad('the audit entry it fixed has changed or is gone');
      }
      prev = s.hash;
      seq = Number(s.seq);
      checked++;
    }
  }
  return { ok: true, checked, head: prev };
}

/**
 * The proof for one recording: the latest seal that covers it, where it sits in that seal's tree, and the hashes
 * up to the root. `current` says whether the recording's hashes today are still the sealed ones.
 * @returns {Promise<object>} { sealed:false } when no seal covers it yet
 */
async function proofFor(recordingId, client = db()) {
  const { rows: [item] } = await client.query(
    'SELECT seal_seq, position, leaf FROM evidence_seal_items WHERE recording_id = $1 ORDER BY seal_seq DESC LIMIT 1', [recordingId],
  );
  const input = (await leafInputs(client, [recordingId])).get(recordingId) || null;
  if (!item) return { sealed: false, pending: true };
  const [{ rows: [s] }, { rows: leaves }] = await Promise.all([
    client.query('SELECT seq, payload, hash, signature FROM evidence_seals WHERE seq = $1', [item.seal_seq]),
    client.query('SELECT leaf FROM evidence_seal_items WHERE seal_seq = $1 ORDER BY position', [item.seal_seq]),
  ]);
  const proof = merkleProof(leaves.map((l) => l.leaf), item.position);
  const now = input ? leafHash(input) : null;
  const { rows: [pending] } = await client.query('SELECT seal_pending FROM recordings WHERE id = $1', [recordingId]);
  return {
    sealed: true,
    seal: { payload: s.payload, hash: s.hash, signature: s.signature },
    position: item.position, leaf: item.leaf, proof,
    leafInput: input ? { uuid: input.uuid, manifestSha256: input.manifestSha256, archiveKey: input.archiveKey, files: input.files } : null,
    // files were added since (a chat gaining a batch): the next seal covers them; anything else is tampering
    current: now === item.leaf,
    pending: !!(pending && pending.seal_pending),
    rootOk: rootFromProof(item.leaf, proof) === s.payload.merkleRoot,
  };
}

/** What an evidence export carries: each recording's proof, the seals they point to and the public keys. */
async function bundleFor(recordingIds) {
  const recordings = {};
  const seals = new Map();
  for (const id of recordingIds) {
    const p = await proofFor(id);
    const uuid = p.leafInput ? p.leafInput.uuid : String(id);
    if (!p.sealed) { recordings[uuid] = { sealed: false }; continue; }
    seals.set(p.seal.payload.seq, p.seal);
    recordings[uuid] = { sealed: true, seq: p.seal.payload.seq, position: p.position, leaf: p.leaf, proof: p.proof, leafInput: p.leafInput, current: p.current };
  }
  const { rows: keys } = await db().query('SELECT key_id, public_pem FROM evidence_seal_keys WHERE key_id = ANY($1::text[])', [[...seals.values()].map((s) => s.payload.keyId)]);
  return {
    v: 1, madeAt: new Date().toISOString(),
    publicKeys: Object.fromEntries(keys.map((k) => [k.key_id, k.public_pem])),
    seals: [...seals.values()].sort((a, b) => a.payload.seq - b.payload.seq),
    recordings,
  };
}

module.exports = {
  GENESIS, leafData, leafHash, merkleRoot, merkleProof, rootFromProof, payloadHash, signatureOk, keyIdOf, key, useKey,
  sealOnce, runOnce, storeCopies, start, status, verifyChain, proofFor, bundleFor,
};
