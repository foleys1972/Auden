'use strict';
/**
 * Archive store in a folder on the console's server. Files are written once, hashed and marked read-only.
 * Not WORM: anyone with administrator rights on the server can still change or delete them. Use an S3 Object Lock
 * store (archive-stores/s3.js) where recordings must be immutable.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');

/** @param {{name:string, root:()=>Promise<string>}} o  root: the folder, resolved when used (it is a setting) */
function folderStore({ name, root }) {
  async function abs(key) {
    const r = await root();
    const p = path.resolve(r, ...key.split('/'));
    if (!p.startsWith(path.resolve(r) + path.sep)) throw new Error(`archive key escapes root: ${key}`);
    return p;
  }

  return {
    name,
    type: 'folder',
    worm: false,
    async location() { return root(); },

    /** Copies a file in. Refuses to overwrite. @returns {Promise<{size:number, sha256:string}>} */
    async putFile(key, src) {
      const dest = await abs(key);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const hash = crypto.createHash('sha256');
      let size = 0;
      const out = fs.createWriteStream(dest, { flags: 'wx' }); // wx: fail if it exists
      await pipeline(fs.createReadStream(src), async function* (source) {
        for await (const chunk of source) { hash.update(chunk); size += chunk.length; yield chunk; }
      }, out);
      fs.chmodSync(dest, 0o444); // read-only
      return { size, sha256: hash.digest('hex') };
    },

    async putBuffer(key, buf) {
      const dest = await abs(key);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, buf, { flag: 'wx' });
      fs.chmodSync(dest, 0o444);
      return { size: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex') };
    },

    /** A local path to read the file from (here: the file itself; it may not exist). */
    localFile: abs,

    async exists(key) { return fs.existsSync(await abs(key)); },

    async hashFile(key) {
      const p = await abs(key);
      if (!fs.existsSync(p)) return null;
      const hash = crypto.createHash('sha256');
      await pipeline(fs.createReadStream(p), async function* (source) { for await (const c of source) hash.update(c); });
      return hash.digest('hex');
    },

    /** One file written by an archive attempt that failed. */
    async removeFile(key) {
      const p = await abs(key);
      if (fs.existsSync(p)) { fs.chmodSync(p, 0o666); fs.rmSync(p, { force: true }); }
    },

    /** A recording's folder (retention purge, or an archive attempt that failed). */
    async removeTree(prefix) {
      const dir = await abs(prefix);
      if (!fs.existsSync(dir)) return;
      const unlock = (p) => {
        for (const e of fs.readdirSync(p, { withFileTypes: true })) {
          const q = path.join(p, e.name);
          if (e.isDirectory()) unlock(q); else fs.chmodSync(q, 0o666);
        }
      };
      unlock(dir);
      fs.rmSync(dir, { recursive: true, force: true });
      // folders left empty above it (site / person / year / month / day) go too, never the archive root
      const top = path.resolve(await root());
      for (let p = path.dirname(dir); p.startsWith(top + path.sep); p = path.dirname(p)) {
        try { if (fs.readdirSync(p).length) break; fs.rmdirSync(p); } catch { break; }
      }
    },

    /** Folders have no retention lock or legal hold: the console enforces both. */
    async lock() { return { files: 0 }; },

    async usage() {
      const r = await root();
      let bytes = 0;
      let files = 0;
      const walk = (p) => {
        for (const e of fs.readdirSync(p, { withFileTypes: true })) {
          const q = path.join(p, e.name);
          if (e.isDirectory()) walk(q); else { bytes += fs.statSync(q).size; files++; }
        }
      };
      if (fs.existsSync(r)) walk(r);
      return { root: r, bytes, files };
    },
  };
}

module.exports = { folderStore };
