'use strict';
/**
 * Store-and-forward: finished sessions wait in the spool (one folder each, complete when
 * session.json exists) and are uploaded to the console's ingest API. A folder is deleted only
 * after the console confirms the archived SHA-256 of every file. Survives restarts and outages.
 */
const fs = require('fs');
const path = require('path');
const contention = require('../../common/contention');

class Uploader {
  /**
   * @param {object} o
   * @param {string} o.spoolDir
   * @param {import('./console-client').ConsoleClient} o.client
   * @param {import('pino').Logger} o.log
   */
  constructor(o) {
    Object.assign(this, o);
    this.backoff = new Map(); // session key -> { attempts, nextAt }
    this.errors = 0;
    this.lastError = null;
    this.busy = false;
  }

  start() {
    this.timer = setInterval(() => this.runOnce().catch((err) => this.log.error({ err }, 'upload loop failed')), 3000);
    setImmediate(() => this.runOnce().catch(() => {}));
  }

  stop() { clearInterval(this.timer); }

  /** Sessions waiting in the spool. */
  pending() {
    if (!fs.existsSync(this.spoolDir)) return [];
    return fs.readdirSync(this.spoolDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && fs.existsSync(path.join(this.spoolDir, d.name, 'session.json')))
      .map((d) => d.name);
  }

  usage() {
    let bytes = 0;
    let sessions = 0;
    if (!fs.existsSync(this.spoolDir)) return { bytes, sessions };
    for (const d of fs.readdirSync(this.spoolDir, { withFileTypes: true })) {
      if (!d.isDirectory() || d.name === '.upgrades') continue;
      sessions++;
      for (const f of fs.readdirSync(path.join(this.spoolDir, d.name))) bytes += fs.statSync(path.join(this.spoolDir, d.name, f)).size;
    }
    return { bytes, sessions };
  }

  async runOnce() {
    if (this.busy) return;
    this.busy = true;
    try {
      for (const key of this.pending()) {
        const b = this.backoff.get(key);
        if (b && Date.now() < b.nextAt) continue;
        try {
          await contention.waitForRoom(); // capture first: uploads wait while the server is busy
          await this.upload(key);
          this.backoff.delete(key);
          if (!this.backoff.size && !this.pending().length) {
            this.errors = 0;
            this.lastError = null;
          }
        } catch (err) {
          this.errors++;
          this.lastError = String(err.message || err).slice(0, 300);
          const attempts = (b ? b.attempts : 0) + 1;
          const wait = Math.min(300000, 2000 * 2 ** Math.min(attempts, 8));
          this.backoff.set(key, { attempts, nextAt: Date.now() + wait });
          this.log.warn({ session: key, attempts, retryInSec: Math.round(wait / 1000), err: err.message }, 'upload failed — kept in spool');
        }
      }
    } finally {
      this.busy = false;
    }
  }

  async upload(key) {
    const dir = path.join(this.spoolDir, key);
    const session = JSON.parse(fs.readFileSync(path.join(dir, 'session.json'), 'utf8'));
    for (const s of session.streams) {
      await this.client.putFile(key, s.file, path.join(dir, s.file), s.sha256);
    }
    const out = await this.client.postSession(key, session);
    // delete local copies only if the console archived exactly what we recorded
    const byFile = new Map((out.files || []).filter((f) => f.file).map((f) => [String(f.file), f.sha256]));
    const byLabel = new Map((out.files || []).map((f) => [String(f.label), f.sha256]));
    const mismatch = session.streams.filter((s) => {
      const got = (s.file && byFile.has(String(s.file))) ? byFile.get(String(s.file)) : byLabel.get(String(s.label));
      return got !== s.sha256;
    });
    if (mismatch.length) throw new Error(`console archived different hashes for ${mismatch.map((m) => m.file).join(', ')} — keeping spool copy`);
    fs.rmSync(dir, { recursive: true, force: true });
    this.log.info({ session: key, uuid: out.uuid, duplicate: !!out.duplicate }, 'uploaded and confirmed — spool copy removed');
  }
}

module.exports = { Uploader };
