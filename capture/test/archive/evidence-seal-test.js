#!/usr/bin/env node
'use strict';
/**
 * Evidence seals (server/services/evidence-seal.js) and the offline verifier that ships in evidence exports.
 *
 *   node test/archive/evidence-seal-test.js          the tree, proofs, signatures and the offline verifier: no database
 *   node test/archive/evidence-seal-test.js --db     also seals what is waiting in the console database and checks the
 *                                                    chain and a proof. This applies migration 021 if it has not run
 *                                                    yet and signs real seals with the console's key (data/).
 */
process.chdir(require('path').join(__dirname, '..', '..'));
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const seal = require('../../server/services/evidence-seal');
const audit = require('../../server/services/audit');

let fails = 0;
const check = (ok, label, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra !== '' ? ` — ${extra}` : ''}`); if (!ok) fails++; };
const hex = (s) => crypto.createHash('sha256').update(s).digest('hex');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'siprec-seal-'));

function tree() {
  // RFC 6962: the root of an empty tree is SHA-256 of nothing
  check(seal.merkleRoot([]) === 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', 'tree: an empty tree has the RFC 6962 root');
  let all = true;
  let tamper = true;
  for (const n of [1, 2, 3, 4, 5, 7, 8, 9, 16, 17, 33, 100]) {
    const leaves = Array.from({ length: n }, (_, i) => hex(`leaf ${n} ${i}`));
    const root = seal.merkleRoot(leaves);
    for (let i = 0; i < n; i++) {
      const proof = seal.merkleProof(leaves, i);
      if (seal.rootFromProof(leaves[i], proof) !== root) all = false;
      if (proof.length > Math.ceil(Math.log2(Math.max(n, 2)))) all = false;
      if (seal.rootFromProof(hex('other'), proof) === root) tamper = false;
    }
    if (n > 1) {
      const moved = [...leaves];
      [moved[0], moved[1]] = [moved[1], moved[0]];
      if (seal.merkleRoot(moved) === root) tamper = false;
    }
  }
  check(all, 'tree: every leaf of trees of 1 to 100 recordings is proved to its root, in at most log2(n) hashes');
  check(tamper, 'tree: a changed leaf, or two leaves swapped, no longer leads to the root');
  const rec = { uuid: 'u1', manifestSha256: hex('m'), files: [{ key: 'a/u1/audio/stream-2.wav', sha256: hex('2') }, { key: 'a/u1/audio/stream-1.wav', sha256: hex('1') }] };
  check(seal.leafHash(rec) === seal.leafHash({ ...rec, files: [...rec.files].reverse() }), 'leaf: the order the files are read in does not matter');
  check(seal.leafHash({ ...rec, files: [rec.files[0], { ...rec.files[1], sha256: hex('x') }] }) !== seal.leafHash(rec)
    && seal.leafHash({ ...rec, manifestSha256: hex('n') }) !== seal.leafHash(rec) && seal.leafHash({ ...rec, files: [rec.files[0]] }) !== seal.leafHash(rec),
  'leaf: a changed file hash, a changed manifest or a removed file changes it');
}

function signing() {
  const { privateKey } = crypto.generateKeyPairSync('ed25519');
  seal.useKey(privateKey);
  const k = seal.key();
  const payload = { v: 1, seq: 1, at: new Date().toISOString(), prevSealHash: seal.GENESIS, count: 0, merkleRoot: seal.merkleRoot([]), auditId: 0, auditHash: seal.GENESIS, keyId: k.keyId };
  const sig = crypto.sign(null, Buffer.from(audit.stable(payload)), privateKey).toString('base64');
  check(seal.signatureOk(payload, sig, k.publicPem), 'signature: a seal verifies with its public key');
  check(!seal.signatureOk({ ...payload, count: 1 }, sig, k.publicPem), 'signature: a changed seal does not');
  const other = crypto.generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' });
  check(!seal.signatureOk(payload, sig, other), 'signature: another key does not verify it');
  check(seal.signatureOk(JSON.parse(JSON.stringify(payload)), sig, k.publicPem) && seal.payloadHash(payload) === seal.payloadHash(Object.fromEntries(Object.entries(payload).reverse())),
    'signature: it survives a round trip through the database (key order does not matter)');
  return { privateKey, k };
}

/** An extracted export, laid out the way services/exports.js builds one. */
function exportFolder(name, { privateKey, k }) {
  const dir = path.join(TMP, name);
  const recs = Array.from({ length: 5 }, (_, i) => {
    const uuid = crypto.randomUUID();
    const archiveKey = `site/person/2026/11/12/${uuid}`;
    const folder = `2026-11-12T10-00-0${i}-000Z_${uuid}`;
    const files = [['audio/stream-call.wav', crypto.randomBytes(4000)], ['original/1-g729.g729', crypto.randomBytes(600)], ['metadata.json', Buffer.from(JSON.stringify({ uuid }))]];
    for (const [n, data] of files) { fs.mkdirSync(path.dirname(path.join(dir, folder, n)), { recursive: true }); fs.writeFileSync(path.join(dir, folder, n), data); }
    const hashes = Object.fromEntries(files.map(([n, d]) => [n, hex(d)]));
    return { uuid, archiveKey, folder, hashes, input: { uuid, manifestSha256: hashes['metadata.json'], archiveKey, files: files.filter(([n]) => n !== 'metadata.json').map(([n]) => ({ key: `${archiveKey}/${n}`, sha256: hashes[n] })) } };
  });
  const leaves = recs.map((r) => seal.leafHash(r.input));
  const payload = { v: 1, seq: 7, at: new Date().toISOString(), prevSealHash: hex('previous'), count: leaves.length, merkleRoot: seal.merkleRoot(leaves), auditId: 99, auditHash: hex('audit'), keyId: k.keyId };
  const s = { payload, hash: seal.payloadHash(payload), signature: crypto.sign(null, Buffer.from(audit.stable(payload)), privateKey).toString('base64') };
  const exported = recs.slice(1, 4); // an export holds some of a seal's recordings, not all
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ recordings: exported.map((r) => ({ uuid: r.uuid, folder: r.folder, files: Object.entries(r.hashes).map(([n, h]) => ({ path: `${r.folder}/${n}`, sha256: h })) })) }));
  fs.mkdirSync(path.join(dir, 'evidence'));
  fs.writeFileSync(path.join(dir, 'evidence', 'seals.json'), JSON.stringify({
    v: 1, publicKeys: { [k.keyId]: k.publicPem }, seals: [s],
    recordings: Object.fromEntries(exported.map((r) => [r.uuid, { sealed: true, seq: 7, position: recs.indexOf(r), leaf: leaves[recs.indexOf(r)], proof: seal.merkleProof(leaves, recs.indexOf(r)), leafInput: r.input }])),
  }));
  fs.copyFileSync('server/services/evidence-verify-offline.js', path.join(dir, 'evidence', 'verify.js'));
  for (const r of [recs[0], recs[4]]) fs.rmSync(path.join(dir, r.folder), { recursive: true });
  return { dir, exported };
}
function verify(dir) {
  try { return { code: 0, out: execFileSync(process.execPath, [path.join(dir, 'evidence', 'verify.js'), dir], { encoding: 'utf8' }) }; } catch (err) { return { code: err.status, out: String(err.stdout) }; }
}
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

function offline(keys) {
  const good = exportFolder('good', keys);
  const g = verify(good.dir);
  check(g.code === 0 && g.out.includes(keys.k.keyId), 'offline: an untouched export passes, and the key fingerprint is printed', g.out.split('\n').filter((l) => /FAIL/.test(l)).join('; '));

  const a = exportFolder('audio', keys);
  const wavFile = path.join(a.dir, a.exported[0].folder, 'audio', 'stream-call.wav');
  const data = fs.readFileSync(wavFile);
  data[100] ^= 1;
  fs.writeFileSync(wavFile, data);
  check(verify(a.dir).code === 1, 'offline: one changed bit in the audio fails');

  // an insider replaces the audio and "fixes" every hash that is not signed: the manifest and the leaf
  const b = exportFolder('rehashed', keys);
  const f = path.join(b.dir, b.exported[1].folder, 'audio', 'stream-call.wav');
  fs.writeFileSync(f, crypto.randomBytes(4000));
  const m = readJson(path.join(b.dir, 'manifest.json'));
  m.recordings[1].files.find((x) => x.path.endsWith('stream-call.wav')).sha256 = hex(fs.readFileSync(f));
  fs.writeFileSync(path.join(b.dir, 'manifest.json'), JSON.stringify(m));
  const e = readJson(path.join(b.dir, 'evidence', 'seals.json'));
  const li = e.recordings[b.exported[1].uuid].leafInput;
  li.files.find((x) => x.key.endsWith('stream-call.wav')).sha256 = hex(fs.readFileSync(f));
  e.recordings[b.exported[1].uuid].leaf = seal.leafHash(li);
  fs.writeFileSync(path.join(b.dir, 'evidence', 'seals.json'), JSON.stringify(e));
  check(verify(b.dir).code === 1, 'offline: replaced audio with the manifest and leaf re-hashed to match still fails (the signed root does not)');

  // … and re-signs the seal with a key of their own: the sums add up, but under a different fingerprint
  const c = exportFolder('resigned', keys);
  const forged = crypto.generateKeyPairSync('ed25519');
  const e2 = readJson(path.join(c.dir, 'evidence', 'seals.json'));
  const fk = seal.keyIdOf(forged.publicKey);
  e2.seals[0].payload.keyId = fk;
  e2.seals[0].hash = seal.payloadHash(e2.seals[0].payload);
  e2.seals[0].signature = crypto.sign(null, Buffer.from(audit.stable(e2.seals[0].payload)), forged.privateKey).toString('base64');
  e2.publicKeys = { [fk]: forged.publicKey.export({ type: 'spki', format: 'pem' }) };
  fs.writeFileSync(path.join(c.dir, 'evidence', 'seals.json'), JSON.stringify(e2));
  const r = verify(c.dir);
  check(r.code === 0 && r.out.includes(fk) && !r.out.includes(keys.k.keyId), 'offline: a seal re-signed with another key shows that key\'s fingerprint, not the firm\'s (why the fingerprint is held separately)');

  const d = exportFolder('changed-seal', keys);
  const e3 = readJson(path.join(d.dir, 'evidence', 'seals.json'));
  e3.seals[0].payload.count = 6;
  fs.writeFileSync(path.join(d.dir, 'evidence', 'seals.json'), JSON.stringify(e3));
  check(verify(d.dir).code === 1, 'offline: a seal whose contents were changed fails');
}

async function database() {
  const quiet = { info() {}, warn() {}, error() {}, debug() {} };
  const dbm = require('../../server/db');
  await dbm.open(quiet);
  const db = dbm.db();
  seal.useKey(null); // the console's own key from here on
  const before = await seal.status();
  const made = await seal.runOnce(null);
  const after = await seal.status();
  check(after.pending === 0 || made === 20, 'database: recordings waiting are sealed', `${before.pending} waiting before, ${after.pending} after, ${made} seal(s) made, ${after.seals} in all`);
  const chain = await seal.verifyChain();
  check(chain.ok, 'database: every seal follows the last, is signed, matches its recordings and its audit entry', chain.ok ? `${chain.checked} seals` : `seal ${chain.brokenAt}: ${chain.problem}`);
  const { rows: [r] } = await db.query("SELECT i.recording_id AS id FROM evidence_seal_items i JOIN recordings r ON r.id = i.recording_id WHERE r.status = 'archived' ORDER BY i.seal_seq DESC, i.position LIMIT 1");
  if (r) {
    const p = await seal.proofFor(r.id);
    check(p.sealed && p.rootOk && p.current && seal.rootFromProof(seal.leafHash(p.leafInput), p.proof) === p.seal.payload.merkleRoot, 'database: a recording\'s hashes today lead to its signed seal', `seal ${p.seal.payload.seq}, ${p.proof.length} hashes`);
    const changed = { ...p.leafInput, files: p.leafInput.files.map((f, i) => (i ? f : { ...f, sha256: hex('tampered') })) };
    check(seal.rootFromProof(seal.leafHash(changed), p.proof) !== p.seal.payload.merkleRoot, 'database: with one file hash changed they no longer do');
    const b = await seal.bundleFor([r.id]);
    check(b.seals.length === 1 && Object.keys(b.publicKeys).length === 1 && b.recordings[p.leafInput.uuid].sealed, 'database: the export bundle carries the proof, the seal and the public key');
  } else check(true, 'database: no archived recording to prove (empty system)');
  const { rows: [a] } = await db.query("SELECT COUNT(*)::int AS n FROM audit_log WHERE action = 'evidence.sealed'");
  check(a.n >= after.seals, 'database: every seal is in the audit trail', `${a.n} entries`);
  await dbm.close();
}

(async () => {
  tree();
  const keys = signing();
  offline(keys);
  if (process.argv.includes('--db')) await database();
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(fails ? `\n${fails} FAILED` : '\nall passed');
  process.exit(fails ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(1); });
