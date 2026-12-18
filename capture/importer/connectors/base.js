'use strict';
/**
 * Shared connector plumbing: resume points (kept in the console, so a replacement import server carries on
 * where the old one stopped), spooling recordings and chat batches, and per-stream statistics.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DAY = 86400000;
const hash = (s, n = 24) => crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, n);
const dayOf = (d) => new Date(d).toISOString().slice(0, 10);
const safeName = (n) => String(n || 'file').replace(/[^A-Za-z0-9._-]/g, '_').slice(-80) || 'file';
const extOf = (n, fallback = '') => {
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(String(n || ''));
  return m ? `.${m[1].toLowerCase()}` : fallback;
};

class Connector {
  /**
   * @param {object} job  from the console: {id, type, name, config, secrets, cursors, mappedIdentities}
   * @param {object} ctx  {client, spool, media, log, tmpDir, stopping:()=>boolean}
   */
  constructor(job, ctx) {
    this.job = job;
    this.ctx = ctx;
    this.cfg = job.config || {};
    this.sec = job.secrets || {};
    this.log = ctx.log.child({ integration: job.id, type: job.type });
    this.stats = {};
  }

  stat(stream) {
    if (!this.stats[stream]) this.stats[stream] = { imported: 0, skipped: 0, errors: 0, lastError: null, cursor: null };
    return this.stats[stream];
  }

  /** Streams this connector imports, given its settings (overridden). */
  streams() { return []; }

  /** One pass over one stream (overridden). */
  // eslint-disable-next-line no-unused-vars
  async runStream(stream) {}

  /** Where to start: the saved resume point, else the configured first day, else `defaultBackMs` ago. */
  since(stream, defaultBackMs = DAY) {
    const c = this.job.cursors && this.job.cursors[stream];
    if (c && c.since) return new Date(c.since);
    if (this.cfg.importFrom) return new Date(`${this.cfg.importFrom}T00:00:00Z`);
    return new Date(Date.now() - defaultBackMs);
  }

  async saveCursor(stream, cursor) {
    await this.ctx.client.putCursor(this.job.id, stream, cursor);
    this.job.cursors = { ...(this.job.cursors || {}), [stream]: cursor };
    this.stat(stream).cursor = cursor.since || cursor.lastFile || null;
  }

  /** Platform ids already archived, from a list (asked in chunks). */
  async known(refs) {
    const out = new Set();
    for (let i = 0; i < refs.length; i += 1000) {
      const { known } = await this.ctx.client.known(this.job.id, refs.slice(i, i + 1000));
      known.forEach((k) => out.add(k));
    }
    return out;
  }

  stopping() { return this.ctx.stopping(); }

  workDir(tag) { return this.ctx.spool.workDir(`${this.job.id}-${tag}`); }

  /**
   * Spools a recording (voice or video meeting).
   * @param {string} work  folder holding the files
   * @param {object} r  {sourceRef, startTime, endTime?, durationMs?, mediaType, channel, subject?, direction?, localParty?, remoteParty?,
   *                     identities:[{kind,value}], participants:[{kind,value,name,internal}], streams:[{label,file,role,name?}],
   *                     originals:[{label,file,name,contentType}], transcript?, source?}
   */
  async emitRecording(work, r) {
    const streams = [
      ...r.streams.map((s) => ({ label: s.label, file: s.file, role: s.role || 'mixed', name: s.name || null, kind: 'audio' })),
      ...(r.originals || []).map((o) => ({ label: o.label, file: o.file, kind: o.kind || 'original', name: o.name, contentType: o.contentType || null })),
    ];
    const body = {
      integrationId: this.job.id, sourceRef: r.sourceRef, startTime: new Date(r.startTime).toISOString(),
      endTime: r.endTime ? new Date(r.endTime).toISOString() : undefined, durationMs: r.durationMs,
      mediaType: r.mediaType || 'voice', channel: r.channel, subject: r.subject || null, direction: r.direction || 'unknown',
      localParty: r.localParty || null, remoteParty: r.remoteParty || null, callRef: r.callRef || null,
      identities: (r.identities || []).filter((x) => x && x.value), participants: r.participants || [], streams,
      transcript: r.transcript || [], source: r.source || null,
    };
    const key = await this.ctx.spool.add(work, { type: 'recording', key: `imp-${this.job.id}-${hash(r.sourceRef)}`, body, files: streams.map((s) => s.file) });
    return key;
  }

  /**
   * Spools a chat batch. Messages are written to chat-<hash>.json (the archived evidence of this delivery).
   * @param {object} c  {sourceRef, channel, subject?, participants, messages:[…], conversation?: platform metadata,
   *                     attachments?:[{label, path, name, contentType}], localParty?, remoteParty?}
   */
  async emitChat(c) {
    const work = this.workDir('chat');
    const payload = { platform: this.job.type, integration: this.job.name, sourceRef: c.sourceRef, fetchedAt: new Date().toISOString(),
      conversation: c.conversation || null, messages: c.messages };
    const text = JSON.stringify(payload, null, 1);
    const tag = hash(`${c.sourceRef}\n${text.replace(/"fetchedAt":"[^"]*"/, '')}`, 20);
    const batchFile = `chat-${tag}.json`;
    fs.writeFileSync(path.join(work, batchFile), text);
    const atts = [];
    for (const [i, a] of (c.attachments || []).entries()) {
      const file = `att-${tag.slice(0, 8)}-${i + 1}${extOf(a.name)}`;
      fs.copyFileSync(a.path, path.join(work, file));
      atts.push({ label: a.label, file, name: a.name, contentType: a.contentType || null });
    }
    const body = {
      integrationId: this.job.id, sourceRef: c.sourceRef, channel: c.channel, subject: c.subject || null,
      participants: c.participants || [], localParty: c.localParty || null, remoteParty: c.remoteParty || null,
      batch: { file: batchFile }, attachments: atts,
    };
    return this.ctx.spool.add(work, { type: 'chat', key: `imc-${this.job.id}-${tag}`, body, files: [batchFile, ...atts.map((a) => a.file)] });
  }
}

/** Splits [from, to) into windows of at most `maxMs`. */
function windows(from, to, maxMs) {
  const out = [];
  for (let a = from.getTime(); a < to.getTime(); a += maxMs) out.push([new Date(a), new Date(Math.min(a + maxMs, to.getTime()))]);
  return out;
}

module.exports = { Connector, windows, hash, dayOf, safeName, extOf, DAY };
