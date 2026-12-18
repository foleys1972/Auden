#!/usr/bin/env node
'use strict';
/**
 * The S3 Object Lock archive store, against the lab's local S3 server (scripts/lab-s3.ps1, RustFS on 127.0.0.1:9100):
 *   1. the store: write once, SHA-256 checked, files locked under COMPLIANCE retention and legal hold, nothing locked
 *      can be deleted or shortened, a bucket without Object Lock is refused
 *   2. end to end: a call archived into S3, locked by the background job until its retention date, replayed
 *      and exported from a local copy, and a retention purge refused while the lock is in force
 * Uses its own buckets (siprec-test, siprec-test-nolock). Locked test files stay there until their retention date.
 *   node test/archive/s3-store-test.js [--endpoint http://127.0.0.1:9100]
 */
process.env.TZ = 'UTC';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const ROOT = path.join(__dirname, '..', '..');
const S3 = require(path.join(ROOT, 'node_modules/@aws-sdk/client-s3'));
const config = require(path.join(ROOT, 'server/config'));
const { s3Store } = require(path.join(ROOT, 'server/services/archive-stores/s3'));
const paths = require(path.join(ROOT, 'server/paths'));
const wav = require(path.join(ROOT, 'server/services/wav'));

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : d; };
const ENDPOINT = arg('endpoint', 'http://127.0.0.1:9100');
const KEYS = path.join(ROOT, 'data', 's3-keys');
let fails = 0;
const check = (ok, label, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? ` — ${extra}` : ''}`); if (!ok) fails++; };
const refused = async (p) => { try { await p; return null; } catch (err) { return err; } };
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'siprec-s3-'));
const quiet = { info() {}, warn() {}, error() {}, debug() {}, child() { return quiet; } };

const storeCfg = (bucket) => ({
  type: 's3', endpoint: ENDPOINT, region: 'us-east-1', forcePathStyle: true, bucket, prefix: 'archive',
  accessKeyFile: path.join(KEYS, 'access.key'), secretKeyFile: path.join(KEYS, 'secret.key'), createBucket: true,
});

(async () => {
  if (!fs.existsSync(path.join(KEYS, 'access.key'))) throw new Error('lab S3 not set up: run scripts\\lab-s3.ps1');

  // ------------------------------------------------------------------ 1. the store
  const s = s3Store({ name: 'test-s3', config: storeCfg('siprec-test'), root: ROOT, cacheDir: paths.cacheDir });
  await s.check();
  check(true, 'store: bucket ready with Object Lock (created if missing)');

  const plain = s3Store({ name: 'test-plain', config: { ...storeCfg('siprec-test-nolock'), createBucket: false }, root: ROOT, cacheDir: paths.cacheDir });
  await plain.client.send(new S3.CreateBucketCommand({ Bucket: 'siprec-test-nolock' })).catch(() => {});
  const noLock = await refused(plain.putBuffer(`t/${crypto.randomUUID()}/x.txt`, Buffer.from('x')));
  check(noLock && /Object Lock/.test(noLock.message), 'store: a bucket without Object Lock is refused (recordings would not be immutable)', noLock && noLock.message);

  const rec = `site/person/2026/11/09/${crypto.randomUUID()}`;
  const src = path.join(TMP, 'a.wav');
  fs.writeFileSync(src, crypto.randomBytes(300000));
  const want = crypto.createHash('sha256').update(fs.readFileSync(src)).digest('hex');
  const put = await s.putFile(`${rec}/audio/stream-1.wav`, src);
  check(put.sha256 === want && put.size === 300000, 'store: file uploaded with its SHA-256 checked by the store');
  const again = await refused(s.putFile(`${rec}/audio/stream-1.wav`, src));
  check(again && (again.name === 'PreconditionFailed' || /412/.test(String(again.$metadata && again.$metadata.httpStatusCode))), 'store: a file is never overwritten', again && again.name);
  await s.putBuffer(`${rec}/metadata.json`, Buffer.from('{"a":1}'));
  check(await s.hashFile(`${rec}/audio/stream-1.wav`) === want, 'store: hash read back from the stored bytes');
  check(await s.exists(`${rec}/metadata.json`) && !(await s.exists(`${rec}/nope.json`)), 'store: exists');
  const local = await s.localFile(`${rec}/audio/stream-1.wav`);
  check(fs.existsSync(local) && crypto.createHash('sha256').update(fs.readFileSync(local)).digest('hex') === want, 'store: local copy for replay / exports is identical');
  check(!fs.existsSync(await s.localFile(`${rec}/missing.wav`)), 'store: a missing file gives a path that does not exist');

  // a failed archive attempt can remove what it wrote: nothing is locked yet
  const tmpKey = `${rec}/audio/stream-9.wav`;
  await s.putBuffer(tmpKey, Buffer.from('half-written'));
  await s.removeFile(tmpKey);
  check(!(await s.exists(tmpKey)), 'store: an unlocked file from a failed attempt can be removed');

  const until = new Date(Date.now() + 2 * 86400000);
  const l1 = await s.lock(rec, { until, hold: true });
  const head = await s.client.send(new S3.HeadObjectCommand({ Bucket: 'siprec-test', Key: `archive/${rec}/audio/stream-1.wav` }));
  check(l1.files === 2 && head.ObjectLockMode === 'COMPLIANCE' && Math.abs(new Date(head.ObjectLockRetainUntilDate) - until) < 2000 && head.ObjectLockLegalHoldStatus === 'ON',
    'store: files locked (COMPLIANCE until the retention date) and under legal hold', `${l1.files} files, ${head.ObjectLockMode} ${head.ObjectLockLegalHoldStatus}`);
  const del = await refused(s.removeTree(rec));
  check(del && (del.name === 'AccessDenied' || del.$metadata.httpStatusCode === 403), 'store: a locked recording cannot be deleted', del && del.name);
  const shorter = await refused(s.client.send(new S3.PutObjectRetentionCommand({ Bucket: 'siprec-test', Key: `archive/${rec}/metadata.json`, Retention: { Mode: 'COMPLIANCE', RetainUntilDate: new Date(Date.now() + 3600000) } })));
  check(!!shorter, 'store: retention cannot be shortened, even by the bucket owner');
  await s.lock(rec, { until: new Date(Date.now() + 3600000), hold: false }); // an earlier date: kept as it was
  const h2 = await s.client.send(new S3.HeadObjectCommand({ Bucket: 'siprec-test', Key: `archive/${rec}/metadata.json` }));
  check(h2.ObjectLockLegalHoldStatus === 'OFF' && Math.abs(new Date(h2.ObjectLockRetainUntilDate) - until) < 2000, 'store: legal hold released; asking for an earlier date leaves the later one');

  // ------------------------------------------------------------------ 2. end to end through the console
  // the console's own modules, with the test store as the store for new recordings
  const realGet = config.get;
  config.get = (k) => (k === 'archiveStores' ? { ...(realGet('archiveStores') || {}), 'test-s3': storeCfg('siprec-test') } : k === 'archiveStore' ? 'test-s3' : realGet(k));
  const dbm = require(path.join(ROOT, 'server/db'));
  await dbm.open(quiet);
  const db = dbm.db();
  const store = require(path.join(ROOT, 'server/services/archive-store'));
  const ingest = require(path.join(ROOT, 'server/services/ingest'));
  const lockJob = require(path.join(ROOT, 'server/services/archive-lock'));
  const recordings = require(path.join(ROOT, 'server/services/recordings'));
  let made = null;
  try {
    const { rows: [logger] } = await db.query("SELECT * FROM recorders WHERE role = 'logger' AND enabled ORDER BY id LIMIT 1");
    const tone = path.join(TMP, 'tone.wav');
    const n = 8000 * 5;
    const pcm = Buffer.alloc(n * 2);
    for (let i = 0; i < n; i++) pcm.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / 8000)), i * 2);
    fs.writeFileSync(tone, Buffer.concat([wav.header(pcm.length, 8000, 1), pcm]));
    const out = await ingest.ingest({
      startTime: new Date(Date.now() - 5000).toISOString(), sipCallId: `s3-test-${crypto.randomUUID()}@test`,
      streams: [{ label: '1', role: 'local', path: tone }, { label: '2', role: 'remote', path: tone }],
      localParty: 'S3 Test', remoteParty: 'Counterparty', defaultOrgUnitId: logger.org_unit_id, recorderId: logger.id,
      integrationId: logger.integration_id, metadataStatus: 'siprec_only',
    });
    const { rows: [r] } = await db.query('SELECT * FROM recordings WHERE id = $1', [out.id]);
    made = r;
    check(r.archive_store === 'test-s3', 'console: a new recording is archived in the configured S3 store', r.archive_store);
    await lockJob.runOnce(quiet, { backoff: false });
    const { rows: [r2] } = await db.query('SELECT archive_lock_until, archive_lock_hold, retention_until FROM recordings WHERE id = $1', [r.id]);
    const { rows: streams } = await db.query('SELECT file_key FROM recording_streams WHERE recording_id = $1 ORDER BY label', [r.id]);
    const h = await s.client.send(new S3.HeadObjectCommand({ Bucket: 'siprec-test', Key: `archive/${streams[0].file_key}` }));
    const lockedFor = (new Date(r2.retention_until) - Date.now()) / 86400000;
    check(r2.archive_lock_until && +new Date(r2.archive_lock_until) === +new Date(r2.retention_until) && h.ObjectLockMode === 'COMPLIANCE'
      && Math.abs(new Date(h.ObjectLockRetainUntilDate) - new Date(r2.retention_until)) < 2000,
    'console: the lock job puts its files under COMPLIANCE retention until the recording\'s retention date', `${lockedFor.toFixed(2)} days, ${h.ObjectLockMode}`);
    const v = await store.verify(streams[0].file_key, (await db.query('SELECT sha256 FROM recording_streams WHERE recording_id = $1 ORDER BY label LIMIT 1', [r.id])).rows[0].sha256);
    check(v.ok, 'console: integrity check reads the file back from S3');
    const full = await recordings.get({ can: () => true, has: () => true, at: () => [], units: () => [Number(r.org_unit_id)] }, r.id);
    const rp = await recordings.replayFile(full, true);
    check(rp.file && wav.info(rp.file).channels === 2 && /s3:\/\/siprec-test/.test(full.archive_root || ''), 'console: replays from S3 (via a local copy), archive location shown as the bucket', rp.error || full.archive_root);
    recordings.dropReplayCache(full.uuid);
    // what a retention purge does last (retention.js): remove the files. Before the lock expires the store refuses,
    // so the purge's transaction rolls back (purge() itself is not run here: it would purge the lab's own due recordings)
    const pe = await refused(store.removeTree(r.archive_key, { store: r.archive_store }));
    check(pe && await store.exists(streams[0].file_key), 'console: removing a locked recording\'s files is refused (a purge before the date rolls back)', pe && pe.name);
  } finally {
    if (made) {
      // the database rows go; the locked files stay in the test bucket until their retention date
      for (const t of ['recording_streams', 'recording_participants', 'transcript_segments', 'ingest_sessions', 'recording_enrichments']) await db.query(`DELETE FROM ${t} WHERE recording_id = $1`, [made.id]);
      await db.query('DELETE FROM recordings WHERE id = $1', [made.id]);
    }
    config.get = realGet;
    await dbm.close();
  }

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(fails ? `\n${fails} failed` : '\nall passed');
  process.exit(fails ? 1 : 0);
})().catch((err) => { console.error(err); fs.rmSync(TMP, { recursive: true, force: true }); process.exit(2); });
