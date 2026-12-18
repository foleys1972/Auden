#!/usr/bin/env node
'use strict';
/**
 * Checks an evidence export without the recording system. Needs only Node.js (18 or later):
 *
 *   node evidence/verify.js            run from the folder the export was extracted to
 *
 * For every recording in manifest.json it checks that:
 *   1. each exported file has the SHA-256 the manifest gives;
 *   2. those hashes are the ones in the recording's sealed leaf (its uuid, manifest hash and file hashes);
 *   3. the leaf and its proof lead to the Merkle root of a seal;
 *   4. that seal's hash and Ed25519 signature are valid for a public key in evidence/seals.json.
 * It then prints the fingerprint of each key used. Compare it with the fingerprint your firm holds separately
 * from the recording system: a matching fingerprint is what ties these seals to that system.
 * Exit code 0: everything checked. 1: something failed. 2: could not run.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const root = path.resolve(process.argv[2] || '.');
const sha = (...parts) => { const h = crypto.createHash('sha256'); for (const p of parts) h.update(p); return h.digest(); };
const stable = (v) => {
  if (v === null || typeof v !== 'object') return JSON.stringify(v === undefined ? null : v);
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
};
function fileHash(file) {
  const h = crypto.createHash('sha256');
  const buf = Buffer.allocUnsafe(1024 * 1024);
  const fd = fs.openSync(file, 'r');
  try { let n; while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n)); } finally { fs.closeSync(fd); }
  return h.digest('hex');
}

let manifest;
let ev;
try {
  manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
  ev = JSON.parse(fs.readFileSync(path.join(root, 'evidence', 'seals.json'), 'utf8'));
} catch (err) {
  console.error(`Could not read the export in ${root}: ${err.message}`);
  process.exit(2);
}

let failed = 0;
const say = (ok, text) => { console.log(`${ok ? 'OK  ' : 'FAIL'}  ${text}`); if (!ok) failed++; };

// the seals: hash and signature
const seals = new Map();
const keysUsed = new Set();
for (const s of ev.seals || []) {
  const bytes = Buffer.from(stable(s.payload), 'utf8');
  const pem = (ev.publicKeys || {})[s.payload.keyId];
  let good = sha(bytes).toString('hex') === s.hash && !!pem;
  if (good) {
    const key = crypto.createPublicKey(pem);
    good = sha(key.export({ type: 'spki', format: 'der' })).toString('hex') === s.payload.keyId
      && crypto.verify(null, bytes, key, Buffer.from(s.signature, 'base64'));
  }
  say(good, `seal ${s.payload.seq} of ${s.payload.at}: hash and signature (${s.payload.count} recordings, audit entry ${s.payload.auditId})`);
  if (good) { seals.set(s.payload.seq, s); keysUsed.add(s.payload.keyId); }
}

for (const rec of manifest.recordings || []) {
  const e = (ev.recordings || {})[rec.uuid];
  // 1. exported files against the manifest
  const hashes = new Map();
  let filesOk = true;
  for (const f of rec.files) {
    const p = path.join(root, f.path);
    const actual = fs.existsSync(p) ? fileHash(p) : null;
    hashes.set(f.path.slice(rec.folder.length + 1), actual);
    if (actual !== f.sha256) { filesOk = false; say(false, `${rec.uuid}: ${f.path} ${actual ? 'does not match its hash in the manifest' : 'is missing'}`); }
  }
  if (!e || !e.sealed) { say(false, `${rec.uuid}: not sealed when the export was made (its files ${filesOk ? 'match' : 'do not match'} the manifest)`); continue; }
  // 2. the sealed leaf is made of these hashes
  const li = e.leafInput;
  let leafOk = li.uuid === rec.uuid && hashes.get('metadata.json') === li.manifestSha256;
  for (const f of li.files) {
    const name = f.key.slice(li.archiveKey.length + 1);
    if (hashes.get(name) !== f.sha256) leafOk = false;
  }
  const files = [...li.files].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const leaf = sha(Buffer.from([0]), Buffer.from(['siprec-leaf-v1', li.uuid, li.manifestSha256, ...files.map((f) => `${f.key} ${f.sha256}`)].join('\n'), 'utf8')).toString('hex');
  if (leaf !== e.leaf) leafOk = false;
  // 3. the proof leads to the seal's root
  let h = Buffer.from(e.leaf, 'hex');
  for (const p of e.proof) h = p.side === 'R' ? sha(Buffer.from([1]), h, Buffer.from(p.hash, 'hex')) : sha(Buffer.from([1]), Buffer.from(p.hash, 'hex'), h);
  const seal = seals.get(e.seq);
  const rootOk = !!seal && h.toString('hex') === seal.payload.merkleRoot;
  say(filesOk && leafOk && rootOk, `${rec.uuid}: ${rec.files.length} files ${filesOk ? 'match the manifest' : 'DO NOT match the manifest'}; `
    + `${leafOk ? 'they are the sealed hashes' : 'they are NOT the sealed hashes'}; ${rootOk ? `in seal ${e.seq}, signed ${seal.payload.at}` : 'NOT proved to be in a valid seal'}`);
}

console.log('');
for (const k of keysUsed) console.log(`Sealing key fingerprint (SHA-256): ${k}`);
console.log(failed ? `\n${failed} check(s) FAILED.` : '\nAll checks passed. Compare the fingerprint above with the one your firm holds separately.');
process.exit(failed ? 1 : 0);
