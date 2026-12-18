'use strict';
/**
 * Archive store in an S3 bucket with Object Lock (WORM): AWS S3, or any S3-compatible store that implements
 * Object Lock in COMPLIANCE mode (NetApp StorageGRID, Dell ECS, Wasabi, Ceph, RustFS, ...).
 *
 * Files are written once (If-None-Match: *, with their SHA-256 checked by the store) and unlocked; once the
 * recording is in the database, lock() puts every file under COMPLIANCE retention until the recording's
 * retention date and mirrors legal holds. Until then a failed archive attempt can still remove what it wrote.
 * Nobody, including the bucket's owner, can delete or shorten a COMPLIANCE lock.
 *
 * Config (config/local.json):
 *   "archiveStores": { "<name>": { "type": "s3", "bucket": "...", "region": "eu-west-2",
 *       "endpoint": "https://...",        // not for AWS itself
 *       "forcePathStyle": true,           // most S3-compatible stores
 *       "prefix": "recordings",           // optional folder inside the bucket
 *       "accessKeyFile": "...", "secretKeyFile": "...",   // or accessKeyId / secretAccessKey, or the AWS default chain
 *       "createBucket": false } }         // lab: create the bucket (with Object Lock) if it is missing
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');
const S3 = require('@aws-sdk/client-s3');

const SINGLE_PUT_MAX = 4.5 * 1024 ** 3; // a PutObject takes up to 5 GiB; bigger files go in parts
const PART = 64 * 1024 * 1024;
const USAGE_CACHE_MS = 10 * 60 * 1000;

const notFound = (err) => err && (err.name === 'NoSuchKey' || err.name === 'NotFound' || (err.$metadata && err.$metadata.httpStatusCode === 404));

async function sha256OfFile(file) {
  const h = crypto.createHash('sha256');
  let size = 0;
  await pipeline(fs.createReadStream(file, { highWaterMark: 1 << 20 }), async function* (src) { for await (const c of src) { h.update(c); size += c.length; } });
  return { sha: h.digest(), size };
}

/**
 * @param {{name:string, config:object, root:string, cacheDir:()=>string}} o  root: the repo folder (relative key files)
 */
function s3Store({ name, config: cfg, root, cacheDir }) {
  if (!cfg.bucket) throw new Error(`archive store ${name}: "bucket" is required`);
  const readKey = (f) => fs.readFileSync(path.isAbsolute(f) ? f : path.join(root, f), 'utf8').trim();
  const credentials = cfg.accessKeyFile ? { accessKeyId: readKey(cfg.accessKeyFile), secretAccessKey: readKey(cfg.secretKeyFile) }
    : cfg.accessKeyId ? { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey } : undefined; // else the AWS default chain
  const client = new S3.S3Client({
    region: cfg.region || 'us-east-1',
    endpoint: cfg.endpoint || undefined,
    forcePathStyle: !!cfg.forcePathStyle,
    credentials,
    // the SHA-256 is computed here and sent with each upload; no extra trailing checksums (not every store has them)
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
  const Bucket = cfg.bucket;
  const prefix = cfg.prefix ? `${String(cfg.prefix).replace(/^\/+|\/+$/g, '')}/` : '';
  const obj = (key) => `${prefix}${key}`;
  const cachePath = (key) => path.join(cacheDir(), 's3', name, ...key.split('/'));
  let usageCache = null;
  let checked = null;

  /** Every version under a recording's folder (normally one per file: files are never overwritten). */
  async function versions(pfx) {
    const out = [];
    let KeyMarker; let VersionIdMarker;
    do {
      const r = await client.send(new S3.ListObjectVersionsCommand({ Bucket, Prefix: obj(`${pfx}/`), KeyMarker, VersionIdMarker }));
      for (const v of r.Versions || []) out.push({ Key: v.Key, VersionId: v.VersionId, marker: false });
      for (const d of r.DeleteMarkers || []) out.push({ Key: d.Key, VersionId: d.VersionId, marker: true });
      KeyMarker = r.IsTruncated ? r.NextKeyMarker : undefined;
      VersionIdMarker = r.IsTruncated ? r.NextVersionIdMarker : undefined;
    } while (KeyMarker);
    return out;
  }

  const store = {
    name,
    type: 's3',
    worm: true,
    async location() { return `s3://${Bucket}/${prefix}${cfg.endpoint ? ` (${cfg.endpoint})` : ''}`; },

    /** The bucket exists and has Object Lock enabled (created if allowed). Throws otherwise: no WORM, no archiving. */
    async check() {
      if (checked) return checked;
      checked = (async () => {
        try {
          await client.send(new S3.HeadBucketCommand({ Bucket }));
        } catch (err) {
          if (!notFound(err) || !cfg.createBucket) throw new Error(`archive store ${name}: bucket ${Bucket} not reachable: ${err.name} ${err.message}`);
          await client.send(new S3.CreateBucketCommand({ Bucket, ObjectLockEnabledForBucket: true }));
        }
        const lock = await client.send(new S3.GetObjectLockConfigurationCommand({ Bucket })).catch((err) => ({ err }));
        if (lock.err || !lock.ObjectLockConfiguration || lock.ObjectLockConfiguration.ObjectLockEnabled !== 'Enabled') {
          throw new Error(`archive store ${name}: bucket ${Bucket} does not have Object Lock enabled: recordings would not be immutable`);
        }
        return true;
      })();
      checked.catch(() => { checked = null; }); // try again next time
      return checked;
    },

    /** Uploads a file once, its SHA-256 checked by the store. @returns {Promise<{size:number, sha256:string}>} */
    async putFile(key, src) {
      await store.check();
      const { sha, size } = await sha256OfFile(src);
      if (size <= SINGLE_PUT_MAX) {
        await client.send(new S3.PutObjectCommand({
          Bucket, Key: obj(key), Body: fs.createReadStream(src, { highWaterMark: 1 << 20 }), ContentLength: size,
          ChecksumSHA256: sha.toString('base64'), IfNoneMatch: '*',
        }));
      } else {
        // multi-day calls: in parts, each with its own SHA-256; the whole file is re-checked against `sha` by verify()
        if (await store.exists(key)) throw new Error(`archive file already exists: ${key}`);
        const up = await client.send(new S3.CreateMultipartUploadCommand({ Bucket, Key: obj(key), ChecksumAlgorithm: 'SHA256' }));
        try {
          const parts = [];
          const fd = await fs.promises.open(src, 'r');
          try {
            const buf = Buffer.alloc(PART);
            for (let n = 1, pos = 0; pos < size; n++, pos += PART) {
              const { bytesRead } = await fd.read(buf, 0, PART, pos);
              const body = buf.subarray(0, bytesRead);
              const ChecksumSHA256 = crypto.createHash('sha256').update(body).digest('base64');
              const r = await client.send(new S3.UploadPartCommand({ Bucket, Key: obj(key), UploadId: up.UploadId, PartNumber: n, Body: body, ChecksumSHA256 }));
              parts.push({ PartNumber: n, ETag: r.ETag, ChecksumSHA256 });
            }
          } finally {
            await fd.close();
          }
          await client.send(new S3.CompleteMultipartUploadCommand({ Bucket, Key: obj(key), UploadId: up.UploadId, MultipartUpload: { Parts: parts }, IfNoneMatch: '*' }));
        } catch (err) {
          await client.send(new S3.AbortMultipartUploadCommand({ Bucket, Key: obj(key), UploadId: up.UploadId })).catch(() => {});
          throw err;
        }
      }
      usageCache = null;
      return { size, sha256: sha.toString('hex') };
    },

    async putBuffer(key, buf) {
      await store.check();
      const sha = crypto.createHash('sha256').update(buf).digest();
      await client.send(new S3.PutObjectCommand({ Bucket, Key: obj(key), Body: buf, ContentLength: buf.length, ChecksumSHA256: sha.toString('base64'), IfNoneMatch: '*' }));
      usageCache = null;
      return { size: buf.length, sha256: sha.toString('hex') };
    },

    /**
     * A local copy to read (replay, ffmpeg, exports). Archived files never change, so a cached copy stays valid.
     * A file that is not in the store gives a path that does not exist.
     */
    async localFile(key) {
      const p = cachePath(key);
      if (fs.existsSync(p)) {
        const now = new Date();
        try { fs.utimesSync(p, now, now); } catch { /* read-only: fine */ } // recently used: kept by the cache sweep
        return p;
      }
      fs.mkdirSync(path.dirname(p), { recursive: true });
      const tmp = `${p}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.part`;
      try {
        const r = await client.send(new S3.GetObjectCommand({ Bucket, Key: obj(key) }));
        await pipeline(r.Body, fs.createWriteStream(tmp));
        fs.renameSync(tmp, p);
      } catch (err) {
        fs.rmSync(tmp, { force: true });
        if (!notFound(err)) throw err;
      }
      return p;
    },

    async exists(key) {
      try { await client.send(new S3.HeadObjectCommand({ Bucket, Key: obj(key) })); return true; } catch (err) { if (notFound(err)) return false; throw err; }
    },

    /** SHA-256 of the stored bytes, read back from the store (not the store's own record of it). */
    async hashFile(key) {
      let r;
      try { r = await client.send(new S3.GetObjectCommand({ Bucket, Key: obj(key) })); } catch (err) { if (notFound(err)) return null; throw err; }
      const h = crypto.createHash('sha256');
      await pipeline(r.Body, async function* (src) { for await (const c of src) h.update(c); });
      return h.digest('hex');
    },

    /** One file written by an archive attempt that failed (still unlocked). */
    async removeFile(key) {
      const r = await client.send(new S3.ListObjectVersionsCommand({ Bucket, Prefix: obj(key) }));
      for (const v of [...(r.Versions || []), ...(r.DeleteMarkers || [])].filter((x) => x.Key === obj(key))) {
        await client.send(new S3.DeleteObjectCommand({ Bucket, Key: v.Key, VersionId: v.VersionId }));
      }
      fs.rmSync(cachePath(key), { force: true });
      usageCache = null;
    },

    /**
     * Every version of a recording's files. The store refuses while a COMPLIANCE lock or legal hold is in force:
     * the error is thrown (a retention purge then rolls back and tries again later).
     */
    async removeTree(pfx) {
      for (const v of await versions(pfx)) await client.send(new S3.DeleteObjectCommand({ Bucket, Key: v.Key, VersionId: v.VersionId }));
      fs.rmSync(path.join(cacheDir(), 's3', name, ...pfx.split('/')), { recursive: true, force: true });
      usageCache = null;
    },

    /**
     * COMPLIANCE retention until `until` and the legal hold on every file of a recording.
     * Retention is only ever extended (the store refuses to shorten it); a date already past is left alone.
     * @returns {Promise<{files:number}>}
     */
    async lock(pfx, { until, hold }) {
      let files = 0;
      const keep = until && new Date(until).getTime() > Date.now() + 60000;
      for (const v of await versions(pfx)) {
        if (v.marker) continue;
        if (keep) {
          try {
            await client.send(new S3.PutObjectRetentionCommand({ Bucket, Key: v.Key, VersionId: v.VersionId, Retention: { Mode: 'COMPLIANCE', RetainUntilDate: new Date(until) } }));
          } catch (err) {
            // already locked for longer (retention is never shortened): fine, anything else is not
            const cur = await client.send(new S3.GetObjectRetentionCommand({ Bucket, Key: v.Key, VersionId: v.VersionId })).catch(() => null);
            const curUntil = cur && cur.Retention && cur.Retention.RetainUntilDate;
            if (!(cur && cur.Retention.Mode === 'COMPLIANCE' && curUntil && new Date(curUntil) >= new Date(until))) throw err;
          }
        }
        await client.send(new S3.PutObjectLegalHoldCommand({ Bucket, Key: v.Key, VersionId: v.VersionId, LegalHold: { Status: hold ? 'ON' : 'OFF' } }));
        files++;
      }
      return { files };
    },

    async usage() {
      if (usageCache && Date.now() - usageCache.at < USAGE_CACHE_MS) return usageCache.value;
      let bytes = 0;
      let files = 0;
      let ContinuationToken;
      do {
        const r = await client.send(new S3.ListObjectsV2Command({ Bucket, Prefix: prefix || undefined, ContinuationToken }));
        for (const o of r.Contents || []) { bytes += Number(o.Size || 0); files++; }
        ContinuationToken = r.IsTruncated ? r.NextContinuationToken : undefined;
      } while (ContinuationToken);
      usageCache = { at: Date.now(), value: { root: await store.location(), bytes, files } };
      return usageCache.value;
    },

    client, // tests
  };
  return store;
}

module.exports = { s3Store };
