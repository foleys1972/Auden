'use strict';
/**
 * Bloomberg compliance feed: Instant Bloomberg (IB) chat and Bloomberg MSG, delivered as daily XML files
 * (f<firm>.ib.<yyyymmdd>.xml, f<firm>.msg.<yyyymmdd>.xml), often PGP-encrypted (.gpg), with attachments in
 * f<firm>.att.<yyyymmdd>.tar.gz. Files are collected by SFTP into the feed folder (optional) or dropped
 * there by another process. Each file is processed once and moved to processed/ after its items are spooled.
 *
 *  IB  <FileDump><Conversation><RoomID/><StartTime/><ParticipantEntered/><Message/><Attachment/><ParticipantLeft/><EndTime/></Conversation>…
 *      → one chat record per room per day. IB messages carry no id: a stable id is derived from room, time,
 *        sender and text, so re-processing a file never duplicates.
 *  MSG <FileDump><Message><MsgID/><MsgTime/><Sender/><Recipient/><Subject/><MsgBody/><Attachment/></Message>…
 *      → one record per message (email-like).
 *
 * Element names follow Bloomberg's Vault feed XML; confirm against a sample from your firm.
 */
const fs = require('fs');
const path = require('path');
const xml2js = require('xml2js');
const { Connector, hash, dayOf } = require('./base');
const { run } = require('../lib/media');

const FEED_RE = /\.(ib|msg)\.(\d{8})\.xml(\.gpg|\.pgp)?$/i;
const ATT_RE = /\.att\.(\d{8})\.tar(\.gz)?(\.gpg|\.pgp)?$/i;
const arr = (x) => (x === undefined || x === null ? [] : Array.isArray(x) ? x : [x]);
const txt = (x) => (x === undefined || x === null ? '' : typeof x === 'string' ? x : x._ !== undefined ? String(x._) : typeof x === 'object' ? '' : String(x));

class BloombergConnector extends Connector {
  streams() { return ['files']; }

  get dir() { return this.cfg.dropFolder; }

  async runStream() {
    const st = this.stat('files');
    if (!this.dir) throw new Error('feed folder not set');
    fs.mkdirSync(path.join(this.dir, 'processed'), { recursive: true });
    if (this.cfg.sftpHost) {
      try { await this.fetchSftp(); } catch (err) { st.errors++; st.lastError = `SFTP: ${err.message}`; this.log.warn({ err: err.message }, 'SFTP collection failed'); }
    }
    const names = fs.readdirSync(this.dir).filter((n) => fs.statSync(path.join(this.dir, n)).isFile()).sort();
    // attachments first, so messages can link the files of the same day
    const attDirs = new Map();
    for (const n of names.filter((x) => ATT_RE.test(x))) {
      if (this.stopping()) return;
      try { attDirs.set(ATT_RE.exec(n)[1], await this.unpackAttachments(n)); } catch (err) { st.errors++; st.lastError = `${n}: ${err.message}`; }
    }
    let last = null;
    for (const n of names.filter((x) => FEED_RE.test(x))) {
      if (this.stopping()) return;
      const [, kind, date] = FEED_RE.exec(n);
      if ((kind.toLowerCase() === 'ib' && this.cfg.importIB === false) || (kind.toLowerCase() === 'msg' && this.cfg.importMSG === false)) continue;
      try {
        const xmlPath = await this.plain(n);
        const doc = await xml2js.parseStringPromise(fs.readFileSync(xmlPath, 'utf8'), { explicitArray: false, trim: true });
        const att = attDirs.get(date) || null;
        const count = kind.toLowerCase() === 'ib' ? await this.importIB(doc, n, att) : await this.importMSG(doc, n, att);
        st.imported += count;
        if (xmlPath !== path.join(this.dir, n)) fs.rmSync(xmlPath, { force: true });
        this.moveProcessed(n);
        last = n;
      } catch (err) {
        st.errors++; st.lastError = `${n}: ${err.message}`;
        this.log.warn({ file: n, err: err.message }, 'feed file failed — left in place, retried next pass');
      }
    }
    // attachment bundles are moved once every feed file of their day is done
    for (const n of names.filter((x) => ATT_RE.test(x))) {
      const date = ATT_RE.exec(n)[1];
      if (!fs.readdirSync(this.dir).some((x) => FEED_RE.test(x) && FEED_RE.exec(x)[2] === date)) {
        this.moveProcessed(n);
        const d = attDirs.get(date);
        if (d) fs.rmSync(d, { recursive: true, force: true });
      }
    }
    if (last) await this.saveCursor('files', { lastFile: last, at: new Date().toISOString() });
  }

  moveProcessed(n) {
    const dest = path.join(this.dir, 'processed', n);
    if (fs.existsSync(dest)) fs.rmSync(dest, { force: true });
    fs.renameSync(path.join(this.dir, n), dest);
  }

  /** Decrypts a .gpg/.pgp file with the configured gpg. The passphrase goes in on stdin, never on the command line. */
  async plain(n) {
    const p = path.join(this.dir, n);
    if (!/\.(gpg|pgp)$/i.test(n)) return p;
    const out = path.join(this.ctx.tmpDir, `${n.replace(/\.(gpg|pgp)$/i, '')}.${process.pid}`);
    const args = ['--batch', '--yes', '--quiet', '--pinentry-mode', 'loopback'];
    if (this.sec.gpgPassphrase) args.push('--passphrase-fd', '0');
    await run(this.cfg.gpgPath || 'gpg', [...args, '--output', out, '--decrypt', p], 10 * 60000, this.sec.gpgPassphrase || null);
    return out;
  }

  async unpackAttachments(n) {
    const src = await this.plain(n);
    const dir = path.join(this.ctx.tmpDir, `bbg-att-${ATT_RE.exec(n)[1]}-${this.job.id}`);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    await run(process.platform === 'win32' ? 'tar.exe' : 'tar', [/\.gz$/i.test(src) || /\.gz(\.gpg|\.pgp)?$/i.test(n) ? '-xzf' : '-xf', src, '-C', dir], 30 * 60000);
    if (src !== path.join(this.dir, n)) fs.rmSync(src, { force: true });
    return dir;
  }

  /** Finds an attachment file by its Bloomberg FileID or name in the day's unpacked bundle. */
  attachmentFile(attDir, a) {
    if (!attDir) return null;
    for (const cand of [txt(a.FileID), txt(a.FileName)].filter(Boolean)) {
      const p = path.join(attDir, path.basename(cand));
      if (fs.existsSync(p)) return p;
    }
    return null;
  }

  person(u) {
    if (!u) return [];
    const ui = u.UserInfo || u;
    const name = [txt(ui.FirstName), txt(ui.LastName)].filter(Boolean).join(' ') || txt(ui.LoginName) || null;
    const internal = this.cfg.firmNumber ? txt(ui.FirmNumber) === String(this.cfg.firmNumber) : undefined;
    const out = [];
    if (txt(ui.LoginName)) out.push({ kind: 'login', value: txt(ui.LoginName), name, internal });
    const uuid = txt(ui.UUID) || txt(ui.BloombergUUID);
    if (uuid) out.push({ kind: 'uuid', value: uuid, name, internal });
    const email = txt(ui.CorporateEmailAddress) || txt(ui.EmailAddress) || txt(ui.BloombergEmailAddress);
    if (email) out.push({ kind: 'email', value: email, name, internal });
    return out;
  }

  static when(x) {
    const utc = Number(txt(x && x.DateTimeUTC));
    if (utc) return new Date(utc * 1000).toISOString();
    const d = new Date(txt(x && x.DateTime));
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }

  async importIB(doc, fileName, attDir) {
    const convs = arr(doc && doc.FileDump && doc.FileDump.Conversation);
    let n = 0;
    for (const c of convs) {
      const room = txt(c.RoomID) || `room-${hash(JSON.stringify(c).slice(0, 2000), 12)}`;
      const people = new Map();
      const addPeople = (u) => { for (const p of this.person(u)) people.set(`${p.kind}:${p.value.toLowerCase()}`, p); };
      const events = [];
      const sender = (u) => { const ps = this.person(u); const p = ps[0]; return { senderKind: p ? p.kind : null, senderValue: p ? p.value : null, senderName: p ? p.name : null }; };
      const push = (kind, x, extra) => {
        const at = BloombergConnector.when(x);
        if (!at) return;
        addPeople(x.User);
        events.push({ kind, at, x, extra, ...sender(x.User) });
      };
      arr(c.ParticipantEntered).forEach((x) => push('joined', x));
      arr(c.ParticipantLeft).forEach((x) => push('left', x));
      arr(c.Message).forEach((x) => push('message', x));
      arr(c.Attachment).forEach((x) => push('attachment', x));
      arr(c.History).forEach((x) => push('system', x));
      events.sort((a, b) => a.at.localeCompare(b.at));
      // stable ids: same room + second + sender + text → same id, numbered within the second
      const seq = new Map();
      const byDay = new Map();
      const attachments = new Map();
      for (const e of events) {
        const body = e.kind === 'message' ? txt(e.x.Content) : e.kind === 'attachment' ? txt(e.x.FileName) : e.kind === 'system' ? txt(e.x.Content) : '';
        const base = `${room}|${e.at}|${e.kind}|${e.senderValue}|${body}`;
        const k = seq.get(base) || 0;
        seq.set(base, k + 1);
        const atts = [];
        if (e.kind === 'attachment') {
          const label = `bb-${hash(`${txt(e.x.FileID)}|${txt(e.x.FileName)}`, 12)}`;
          atts.push({ name: txt(e.x.FileName) || txt(e.x.FileID), size: Number(txt(e.x.FileSize)) || null, label });
          const f = this.attachmentFile(attDir, e.x);
          if (f) attachments.set(label, { label, path: f, name: txt(e.x.FileName) || path.basename(f) });
        }
        const msg = { id: `ib-${hash(`${base}|${k}`, 32)}`, sentAt: e.at, senderKind: e.senderKind, senderValue: e.senderValue, senderName: e.senderName,
          body, bodyFormat: 'text', event: e.kind, attachments: atts };
        const day = dayOf(e.at);
        if (!byDay.has(day)) byDay.set(day, []);
        byDay.get(day).push(msg);
      }
      const parts = [...people.values()].sort((a, b) => (b.internal === true) - (a.internal === true));
      for (const [day, messages] of byDay) {
        const used = new Set(messages.flatMap((m) => m.attachments.map((a) => a.label)));
        await this.emitChat({
          sourceRef: `ib:${room}:${day}`, channel: 'bloomberg_ib', subject: `IB ${room}`, participants: parts, messages,
          attachments: [...attachments.values()].filter((a) => used.has(a.label)),
          conversation: { roomId: room, perspective: c.$ && c.$.Perspective, file: fileName, day },
          localParty: (parts.find((p) => p.internal) || parts[0] || {}).name || null, remoteParty: `${people.size} participants`,
        });
        n += messages.length;
      }
    }
    return n;
  }

  async importMSG(doc, fileName, attDir) {
    const msgs = arr(doc && doc.FileDump && doc.FileDump.Message);
    let n = 0;
    for (const m of msgs) {
      const id = txt(m.MsgID) || hash(JSON.stringify(m), 24);
      const at = (() => {
        const u = Number(txt(m.MsgTimeUTC));
        if (u) return new Date(u * 1000).toISOString();
        const d = new Date(txt(m.MsgTime));
        return Number.isNaN(d.getTime()) ? null : d.toISOString();
      })();
      if (!at) continue;
      const from = this.person(m.Sender);
      const people = [...from];
      const recips = arr(m.Recipient).map((r) => ({ type: (r.$ && r.$.DeliveryType) || 'TO', people: this.person(r) }));
      recips.forEach((r) => people.push(...r.people));
      const atts = [];
      const files = [];
      for (const a of arr(m.Attachment)) {
        const label = `bb-${hash(`${txt(a.FileID)}|${txt(a.FileName)}`, 12)}`;
        atts.push({ name: txt(a.FileName) || txt(a.FileID), size: Number(txt(a.FileSize)) || null, label });
        const f = this.attachmentFile(attDir, a);
        if (f) files.push({ label, path: f, name: txt(a.FileName) || path.basename(f) });
      }
      const s = from[0] || {};
      const header = recips.length ? `To: ${recips.filter((r) => r.type === 'TO').map((r) => (r.people[0] || {}).name).filter(Boolean).join(', ')}` : '';
      await this.emitChat({
        sourceRef: `msg:${id}`, channel: 'bloomberg_msg', subject: txt(m.Subject) || '(no subject)',
        participants: people.sort((a, b) => (b.internal === true) - (a.internal === true)),
        messages: [{ id, sentAt: at, senderKind: s.kind || null, senderValue: s.value || null, senderName: s.name || null,
          body: [header, txt(m.MsgBody)].filter(Boolean).join('\n\n'), bodyFormat: 'text', event: 'message', attachments: atts }],
        attachments: files, conversation: { msgId: id, file: fileName, recipients: recips.map((r) => ({ type: r.type, people: r.people })) },
        localParty: s.name || s.value || null, remoteParty: recips.map((r) => (r.people[0] || {}).name).filter(Boolean).slice(0, 3).join(', '),
      });
      n++;
    }
    return n;
  }

  /** Downloads feed files not yet collected (or processed) into the feed folder. */
  async fetchSftp() {
    let Sftp;
    try { Sftp = require('ssh2-sftp-client'); } catch { throw new Error('SFTP needs the ssh2-sftp-client package on the import server (npm install)'); }
    const sftp = new Sftp();
    await sftp.connect({ host: this.cfg.sftpHost, port: Number(this.cfg.sftpPort) || 22, username: this.cfg.sftpUser, password: this.sec.sftpPassword, readyTimeout: 30000 });
    try {
      const remote = this.cfg.sftpRemoteDir || '/';
      const list = await sftp.list(remote);
      for (const f of list) {
        if (f.type !== '-' || !(FEED_RE.test(f.name) || ATT_RE.test(f.name))) continue;
        if (fs.existsSync(path.join(this.dir, f.name)) || fs.existsSync(path.join(this.dir, 'processed', f.name))) continue;
        const tmp = path.join(this.dir, `.${f.name}.part`);
        await sftp.fastGet(`${remote.replace(/\/+$/, '')}/${f.name}`, tmp);
        fs.renameSync(tmp, path.join(this.dir, f.name));
        this.log.info({ file: f.name, bytes: f.size }, 'collected from Bloomberg SFTP');
      }
    } finally {
      await sftp.end().catch(() => {});
    }
  }
}

module.exports = { BloombergConnector };
