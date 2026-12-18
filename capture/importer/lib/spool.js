'use strict';
/**
 * Store-and-forward for imports, like the loggers' spool. Each item is a folder holding its files and
 * item.json (written last, so a folder without it is incomplete and is discarded). An item is deleted only
 * after the console has archived it; until then it survives restarts and console outages.
 *
 * Connectors save an item here BEFORE advancing their resume point, so a crash can only cause a re-fetch,
 * which the console recognises as a duplicate.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const sha256File = (p) => new Promise((resolve, reject) => {
  const h = crypto.createHash('sha256');
  fs.createReadStream(p).on('data', (c) => h.update(c)).on('error', reject).on('end', () => resolve(h.digest('hex')));
});

/**
 * Renames a folder into place. On Windows a scanner (e.g. Defender) briefly holding a freshly written file makes
 * the rename fail with EPERM/EBUSY: retry, then fall back to copy + delete (item.json is copied last, so a
 * half-copied folder is never taken as complete).
 */
async function moveDir(src, dest) {
  for (let i = 0; i < 8; i++) {
    try { fs.renameSync(src, dest); return; } catch (err) {
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) throw err;
      await new Promise((r) => setTimeout(r, 250 * (i + 1)));
    }
  }
  fs.mkdirSync(dest, { recursive: true });
  const names = fs.readdirSync(src).sort((a, b) => (a === 'item.json') - (b === 'item.json'));
  for (const n of names) fs.copyFileSync(path.join(src, n), path.join(dest, n));
  fs.rmSync(src, { recursive: true, force: true });
}

class Spool {
  /** @param {{dir:string, client:any, log:any}} o */
  constructor({ dir, client, log }) {
    this.dir = dir;
    this.client = client;
    this.log = log;
    this.backoff = new Map();
    this.errors = 0;
    this.uploaded = 0;
    this.busy = false;
    fs.mkdirSync(dir, { recursive: true });
  }

  /** A working folder for a new item (files are written into it, then add() seals it). */
  workDir(prefix) {
    const d = path.join(this.dir, `.work-${prefix}-${crypto.randomBytes(6).toString('hex')}`);
    fs.mkdirSync(d, { recursive: true });
    return d;
  }

  /**
   * Seals an item: hashes the files, writes item.json, renames the folder into place.
   * @param {string} work  folder from workDir()
   * @param {{type:'recording'|'chat', key:string, body:object, files:string[]}} item  files: names inside work
   */
  async add(work, item) {
    const key = item.key.replace(/[^A-Za-z0-9._@-]/g, '_').slice(0, 200);
    const final = path.join(this.dir, key);
    if (fs.existsSync(path.join(final, 'item.json'))) { fs.rmSync(work, { recursive: true, force: true }); return key; } // already waiting
    const files = [];
    for (const f of item.files) files.push({ file: f, sha256: await sha256File(path.join(work, f)) });
    fs.writeFileSync(path.join(work, 'item.json'), JSON.stringify({ type: item.type, key, body: item.body, files, queuedAt: new Date().toISOString() }, null, 1));
    fs.rmSync(final, { recursive: true, force: true });
    await moveDir(work, final);
    return key;
  }

  pending() {
    return fs.readdirSync(this.dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('.work-') && fs.existsSync(path.join(this.dir, d.name, 'item.json')))
      .map((d) => d.name).sort();
  }

  usage() {
    let bytes = 0;
    let sessions = 0;
    for (const name of this.pending()) {
      sessions++;
      for (const f of fs.readdirSync(path.join(this.dir, name))) bytes += fs.statSync(path.join(this.dir, name, f)).size;
    }
    return { bytes, sessions };
  }

  /** Leftovers of items that were being built when the process stopped. */
  cleanWork() {
    for (const d of fs.readdirSync(this.dir)) if (d.startsWith('.work-')) fs.rmSync(path.join(this.dir, d), { recursive: true, force: true });
  }

  start() {
    this.cleanWork();
    this.timer = setInterval(() => this.runOnce().catch((err) => this.log.error({ err: err.message }, 'spool upload loop failed')), 3000);
    setImmediate(() => this.runOnce().catch(() => {}));
  }

  stop() { clearInterval(this.timer); }

  async runOnce() {
    if (this.busy) return;
    this.busy = true;
    try {
      // work folders of passes that failed part-way (the item is fetched again on the next pass)
      for (const d of fs.readdirSync(this.dir)) {
        if (!d.startsWith('.work-')) continue;
        try { if (Date.now() - fs.statSync(path.join(this.dir, d)).mtimeMs > 6 * 3600000) fs.rmSync(path.join(this.dir, d), { recursive: true, force: true }); } catch { /* in use */ }
      }
      for (const key of this.pending()) {
        const b = this.backoff.get(key);
        if (b && Date.now() < b.nextAt) continue;
        try {
          await this.upload(key);
          this.backoff.delete(key);
          this.uploaded++;
        } catch (err) {
          this.errors++;
          const attempts = (b ? b.attempts : 0) + 1;
          const wait = Math.min(600000, 2000 * 2 ** Math.min(attempts, 9));
          this.backoff.set(key, { attempts, nextAt: Date.now() + wait });
          this.log.warn({ item: key, attempts, retryInSec: Math.round(wait / 1000), err: err.message }, 'upload failed — kept in spool');
        }
      }
    } finally {
      this.busy = false;
    }
  }

  async upload(key) {
    const dir = path.join(this.dir, key);
    const item = JSON.parse(fs.readFileSync(path.join(dir, 'item.json'), 'utf8'));
    for (const f of item.files) await this.client.putFile(key, f.file, path.join(dir, f.file), f.sha256);
    const hashes = new Map(item.files.map((f) => [f.file, f.sha256]));
    if (item.type === 'chat') {
      const body = { ...item.body, batch: { ...item.body.batch, sha256: hashes.get(item.body.batch.file) },
        attachments: (item.body.attachments || []).map((a) => ({ ...a, sha256: hashes.get(a.file) })) };
      const out = await this.client.postChat(key, body);
      this.log.info({ item: key, uuid: out.uuid, added: out.added, created: !!out.created }, 'chat batch archived — spool copy removed');
    } else {
      const body = { ...item.body, streams: item.body.streams.map((s) => ({ ...s, sha256: hashes.get(s.file) })) };
      const out = await this.client.postSession(key, body);
      // delete the local copy only if the console archived exactly what was imported
      if (!out.duplicate) {
        const archived = new Map((out.files || []).map((f) => [String(f.label), f.sha256]));
        const bad = body.streams.filter((s) => archived.get(String(s.label)) !== s.sha256);
        if (bad.length) throw new Error(`console archived different hashes for ${bad.map((x) => x.file).join(', ')} — keeping spool copy`);
      }
      this.log.info({ item: key, uuid: out.uuid, duplicate: !!out.duplicate }, 'import archived — spool copy removed');
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

module.exports = { Spool, sha256File };
