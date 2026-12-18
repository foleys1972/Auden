'use strict';
/**
 * The archive: where recordings' files live. Callers use archive keys (`<site>/<person>/<y>/<m>/<d>/<uuid>/...`);
 * this module sends each key to the store its recording is in:
 *   local   the archive folder (Settings → Archive → root): archive-stores/folder.js, not WORM
 *   <name>  a store from config/local.json "archiveStores", e.g. an S3 Object Lock bucket: archive-stores/s3.js
 * New recordings go to config "archiveStore" (default "local"). It is set in the server's config file only, never
 * in the web UI, so nobody can move a live system's new recordings to a store without WORM protection.
 */
const fs = require('fs');
const path = require('path');
const settings = require('./settings');
const paths = require('../paths');
const { folderStore } = require('./archive-stores/folder');
const { s3Store } = require('./archive-stores/s3');

const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;
const UUID_SEG = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const cfg = () => require('../config');

const stores = new Map();

/** @returns the store called `name` ('local' is the archive folder) */
function get(name = 'local') {
  if (stores.has(name)) return stores.get(name);
  let s;
  if (name === 'local') {
    s = folderStore({ name, root: async () => paths.ensure((await settings.get('archive')).root) });
  } else {
    const c = (cfg().get('archiveStores') || {})[name];
    if (!c) throw new Error(`archive store "${name}" is not configured (config/local.json "archiveStores")`);
    if (c.type === 's3') s = s3Store({ name, config: c, root: paths.ROOT, cacheDir: paths.cacheDir });
    else if (c.type === 'folder') s = folderStore({ name, root: async () => paths.ensure(c.root) });
    else throw new Error(`archive store "${name}": unknown type ${c.type}`);
  }
  stores.set(name, s);
  return s;
}

/** Where new recordings are archived. */
const defaultName = () => cfg().get('archiveStore') || 'local';

function checkKey(key) {
  if (!KEY_RE.test(key) || key.includes('..')) throw new Error(`invalid archive key: ${key}`);
}

/** The recording folder a key belongs to (its path up to the recording's UUID), or null. */
function recordingKeyOf(key) {
  const segs = key.split('/');
  const i = segs.findIndex((s) => UUID_SEG.test(s));
  return i >= 0 ? segs.slice(0, i + 1).join('/') : null;
}

const known = new Map(); // recording folder → store name (a recording never changes store)
async function storeFor(key, explicit) {
  checkKey(key);
  if (explicit) return get(explicit);
  const rk = recordingKeyOf(key);
  if (rk) {
    if (known.has(rk)) return get(known.get(rk));
    const { rows: [r] } = await require('../db').db().query('SELECT archive_store FROM recordings WHERE archive_key = $1', [rk]);
    if (r) {
      if (known.size > 50000) known.clear();
      known.set(rk, r.archive_store);
      return get(r.archive_store);
    }
  }
  return get(defaultName()); // a recording being archived right now: not in the database yet
}

/** @param {{store?:string}} [o] store: the recording's store (a new recording: defaultName()) */
const putFile = async (key, src, o = {}) => (await storeFor(key, o.store)).putFile(key, src);
const putBuffer = async (key, buf, o = {}) => (await storeFor(key, o.store)).putBuffer(key, buf);
/** A local path to read the file from (an S3 file is fetched into the cache first). It may not exist. */
const localFile = async (key) => (await storeFor(key)).localFile(key);
const exists = async (key) => (await storeFor(key)).exists(key);
const hashFile = async (key) => (await storeFor(key)).hashFile(key);
const removeFile = async (key, o = {}) => (await storeFor(key, o.store)).removeFile(key);
const removeTree = async (prefix, o = {}) => (await storeFor(prefix, o.store)).removeTree(prefix);
/** COMPLIANCE retention and legal hold on a recording's files (no-op on a folder). */
const lock = async (prefix, { until, hold, store }) => (await storeFor(prefix, store)).lock(prefix, { until, hold });

/** @returns {Promise<{ok:boolean, actual:string|null}>} */
async function verify(key, expected) {
  const actual = await hashFile(key);
  return { ok: actual === expected, actual };
}

/** Where a store keeps its files, for people who look after the archive. */
const location = async (name = defaultName()) => get(name).location();
/** Usage of the store new recordings go to. */
const usage = async () => get(defaultName()).usage();
/** The archive folder (the 'local' store), kept for callers that need the folder itself. */
const root = async () => get('local').location();
/** @deprecated name: a local path to read a file from (see localFile) */
const abs = localFile;

/** Removes cached copies of S3 files not used for `maxAgeMs` (replay and exports fetch them again when needed). */
function sweepCache(maxAgeMs = 2 * 60 * 60 * 1000) {
  const top = path.join(paths.cacheDir(), 's3');
  if (!fs.existsSync(top)) return 0;
  let removed = 0;
  const walk = (p) => {
    for (const e of fs.readdirSync(p, { withFileTypes: true })) {
      const q = path.join(p, e.name);
      if (e.isDirectory()) { walk(q); try { if (!fs.readdirSync(q).length) fs.rmdirSync(q); } catch { /* in use */ } continue; }
      try { if (Date.now() - fs.statSync(q).mtimeMs > maxAgeMs) { fs.rmSync(q, { force: true }); removed++; } } catch { /* gone */ }
    }
  };
  walk(top);
  return removed;
}

module.exports = {
  get, defaultName, recordingKeyOf, putFile, putBuffer, localFile, exists, hashFile, verify, removeFile, removeTree, lock,
  location, usage, root, abs, sweepCache,
};
