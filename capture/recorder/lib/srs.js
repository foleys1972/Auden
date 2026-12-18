'use strict';
/**
 * SIPREC recording server (SRS) — the native Windows recorder.
 *
 * Answers SIPREC INVITEs (multipart SDP + rs-metadata) from allowed SBCs over TCP and UDP,
 * receives each participant stream on its own UDP port and writes one WAV per stream into a
 * per-session spool folder. When the session ends the folder gets session.json and the uploader
 * takes it from there. The recorder never ends a call itself (hoot/MRD lines run for days).
 */
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const dgram = require('dgram');
const net = require('net');
const crypto = require('crypto');
const transform = require('sdp-transform');
const sip = require('../../common/sip');
const { allowed, addressValid } = require('../../common/addresses');
const { parseCiscoLeg, ciscoIdentities, pairKey } = require('../../common/cisco');
const g711 = require('./g711');
const { StreamWriter, wavHeader, hashFile } = require('./stream-writer');
const codecs = require('./codecs');
const srtp = require('./srtp');
const tls = require('tls');
const parseSiprecPayload = require('../../lib/payload-parser');
const ext = require('../../common/bt-siprec');

const T1 = 500;
const quiet = { info() {}, warn() {}, error() {}, debug() {} };

/** SDP connection IP for a media line (media-level c=, else session-level). Hold uses 0.0.0.0 — treat as unknown. */
function mediaAddr(session, m) {
  const ip = (m && m.connection && m.connection.ip) || (session && session.connection && session.connection.ip) || null;
  if (!ip || ip === '0.0.0.0' || ip === '::') return null;
  return String(ip).replace(/^::ffff:/, '');
}

/** Lets waiting packets and SIP messages through between calls' file work (a burst of INVITEs would otherwise run back to back). */
const yieldToIo = () => new Promise((resolve) => setImmediate(resolve));

/**
 * writeJsonAtomic without blocking the logger: writes to the same file are queued, so the last one always wins
 * (both legs of a Cisco call update the same meta.json).
 */
const jsonQueue = new Map();
function writeJsonAtomicAsync(file, value) {
  const data = JSON.stringify(value, null, 2);
  const run = async () => {
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    await fsp.writeFile(tmp, data);
    await fsp.rename(tmp, file);
  };
  const next = (jsonQueue.get(file) || Promise.resolve()).catch(() => {}).then(run);
  jsonQueue.set(file, next);
  next.catch(() => {}).finally(() => { if (jsonQueue.get(file) === next) jsonQueue.delete(file); });
  return next;
}

/** Write-then-rename, so a power cut never leaves a truncated file that recovery cannot parse. */
function writeJsonAtomic(file, value) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}


/** How long a port rests after a call that ended without its source saying so (see PortPool.give). */
const PORT_REST_MS = 5 * 60 * 1000;
/** A call ended by its source: the source has stopped sending to the call's ports. */
const endedBySource = (reason) => reason === 'bye' || reason === 'cancelled';
// a call a router is moving to another logger is not sent a BYE from here for this long (the move takes seconds)
const HANDOVER_HOLD_MS = 120000;

/** A BT IPTrade call currently on a loudspeaker (DeviceID 10 or 11) — an open speaker line. */
function onSpeaker(s) {
  const e = s.meta && s.meta.siprec && s.meta.siprec.ext;
  return !!e && (e.sessions || []).some((x) => !x.stop && ['10', '11'].includes(String(ext.pick(x.fields, 'DeviceID'))));
}

/** xml2js document of an rs-metadata body (null if it does not parse). */
function xmlData(xml) {
  return new Promise((resolve) => {
    try { require('xml2js').parseString(xml, (err, out) => resolve(err ? null : out)); } catch { resolve(null); }
  });
}

class PortPool {
  constructor(min, max) {
    this.free = [];
    this.resting = []; // [{ port, until }] in the order they were given back
    for (let p = min + (min % 2); p + 1 <= max; p += 2) this.free.push(p);
  }

  async bind(port, ip) {
    const sock = dgram.createSocket({ type: 'udp4', recvBufferSize: 2 * 1024 * 1024 });
    const okBind = await new Promise((resolve) => {
      sock.once('error', () => resolve(false));
      sock.bind(port, ip, () => resolve(true));
    });
    if (okBind) {
      try { sock.setRecvBufferSize(2 * 1024 * 1024); } catch { /* best effort */ }
      return sock;
    }
    try { sock.close(); } catch { /* not bound */ }
    return null;
  }

  /** Ports whose rest is over go back to the free list. */
  settle() {
    const now = Date.now();
    while (this.resting.length && this.resting[0].until <= now) this.free.push(this.resting.shift().port);
  }

  /** Ports a new call could be given (resting ones included: they are used when nothing else is left). */
  available() {
    this.settle();
    return this.free.length + this.resting.length;
  }

  /** Binds a UDP socket on the next free even port. */
  async take(ip) {
    this.settle();
    // each free port is tried at most once: if all are held by other programs, fail instead of spinning
    for (let tries = this.free.length; tries > 0 && this.free.length; tries--) {
      const port = this.free.shift();
      const sock = await this.bind(port, ip);
      if (sock) return { port, sock };
      this.free.push(port); // in use by something else — try it again later
    }
    // nothing else left: recording the call comes first, so a resting port is used, the longest-rested first
    while (this.resting.length) {
      const { port } = this.resting.shift();
      const sock = await this.bind(port, ip);
      if (sock) return { port, sock };
      this.free.push(port);
    }
    throw new Error('no free RTP ports');
  }

  /**
   * Gives a port back. With `restMs` it is not handed out again for that long (unless no other port is left):
   * the call it carried was closed here without its source ending it, so the source may still be sending to it,
   * and that audio must not reach the next call given the port.
   */
  give(port, restMs = 0) {
    if (this.free.includes(port) || this.resting.some((r) => r.port === port)) return;
    if (restMs > 0) this.resting.push({ port, until: Date.now() + restMs });
    else this.free.push(port);
  }
}

/** The SDP media port of a media line (where its sender says its audio comes from), or null. */
const mediaPort = (m) => (m && Number(m.port)) || null;

/** What sending a request within a call's dialog needs, from the INVITE that set it up (see Srs.sendBye). */
function dialogOf(msg, ctx, toTag) {
  const vias = sip.headers(msg, 'via').flatMap((v) => v.split(/,(?=\s*SIP\/)/));
  const to = sip.header(msg, 'to') || '';
  return {
    callId: sip.header(msg, 'call-id'),
    local: sip.tagOf(to) ? to : `${to};tag=${toTag}`,
    remote: sip.header(msg, 'from') || '',
    target: sip.uriOf(sip.header(msg, 'contact') || '') || null,
    routes: sip.headers(msg, 'record-route'),
    // through a router the connection the INVITE came on is the router's, which passes no requests back
    direct: vias.length <= 1,
    sourceTransport: ((/^\s*SIP\/2\.0\/(\w+)/i.exec(vias[vias.length - 1] || '') || [])[1] || ctx.transport || '').toLowerCase(),
    ctx,
    cseq: 0,
  };
}

/** Identities a SIPREC participant offers for person matching: full SIP URI, plus the user part as extension/phone. */
function identitiesFromAor(aor) {
  if (!aor) return [];
  const out = [{ kind: 'sipUri', value: aor }];
  const user = (/^(?:sips?:)?([^@;]+)@/.exec(aor) || [])[1];
  if (user && /^\+\d{7,15}$/.test(user)) out.push({ kind: 'phone', value: user });
  else if (user && /^\d{2,15}$/.test(user)) out.push({ kind: 'extension', value: user });
  return out;
}



/** SIP headers kept with a recording: call identifiers, identities, transfers and forwarding, the sending device. */
const KEEP_HEADERS = ['cisco-guid', 'session-id', 'user-agent', 'server', 'p-asserted-identity', 'p-preferred-identity', 'remote-party-id',
  'diversion', 'history-info', 'referred-by', 'call-info', 'x-rec-source'];

/**
 * What a recording INVITE said about the call, kept with the recording (the console builds the call metadata from it):
 * Call-ID, Request-URI, From/To with every From-URI parameter (Cisco's x-nearend/x-farend details), the headers above,
 * where it came from, and the SDP media address and codecs.
 */
function signalling(msg, ctx) {
  const clip = (v, n = 500) => String(v).slice(0, n);
  const from = sip.header(msg, 'from') || '';
  const uri = (/<([^>]+)>/.exec(from) || [])[1] || from;
  const fromParams = {};
  for (const p of uri.split(';').slice(1)) {
    const [k, ...v] = p.split('=');
    if (k && k.trim()) fromParams[k.trim().toLowerCase()] = v.length ? clip(decodeURIComponent(v.join('=')), 200) : true;
  }
  const headers = {};
  for (const h of KEEP_HEADERS) {
    const v = sip.headers(msg, h);
    if (v.length) headers[h] = v.slice(0, 5).map((x) => clip(x));
  }
  let sdp = null;
  try {
    const part = msg.body ? sip.parseMultipart(sip.header(msg, 'content-type') || 'application/sdp', msg.body).find((p) => p.type.toLowerCase() === 'application/sdp') : null;
    if (part) {
      const o = transform.parse(part.content);
      sdp = {
        connection: (o.connection && o.connection.ip) || null,
        media: (o.media || []).slice(0, 8).map((m) => ({
          type: m.type, port: m.port, connection: (m.connection && m.connection.ip) || null, direction: m.direction || null, label: m.label || null,
          codecs: (m.rtp || []).map((r) => `${r.codec}/${r.rate}`), ptime: m.ptime || null, protocol: m.protocol || null,
        })),
      };
    }
  } catch { /* no usable SDP */ }
  return {
    callId: sip.header(msg, 'call-id') || null, requestUri: msg.uri ? clip(msg.uri) : null,
    from: clip(from), fromDisplay: ((/^\s*"?([^"<]*?)"?\s*</.exec(from) || [])[1] || '').trim() || null, fromParams,
    to: clip(sip.header(msg, 'to') || ''), headers, signallingFrom: ctx.remote, transport: ctx.transport, sdp,
    // the previous hop (top Via). Through a router this is the router's advertised address and SIP port.
    via: viaHop(msg),
    // the source's own transport (its Via, at the bottom): through a router, ctx.transport is the router's hop
    sourceTransport: ((/^\s*SIP\/2\.0\/(\w+)/i.exec(sip.headers(msg, 'via').flatMap((v) => v.split(/,(?=\s*SIP\/)/)).pop() || '') || [])[1] || '').toLowerCase() || null,
  };
}

/** Sent-by of the top Via: host:port of the previous hop. */
function viaHop(msg) {
  const first = (sip.headers(msg, 'via')[0] || '').trim();
  const m = /^SIP\/2\.0\/\w+\s+([^;\s]+)/i.exec(first);
  if (!m || m[1].length > 80) return null;
  const sent = m[1];
  if (/\]:\d{1,5}$/.test(sent) || (!sent.startsWith('[') && /:\d{1,5}$/.test(sent))) return sent;
  return `${sent}:5060`;
}

/** Router hops on a recording: the SIPREC INVITE, or each Cisco leg. */
function routerHops(meta) {
  const hops = [];
  const add = (sig) => {
    const v = sig && sig.via;
    if (typeof v === 'string' && v && !hops.includes(v)) hops.push(v);
  };
  if (!meta) return hops;
  add(meta.signalling);
  const legs = meta.cisco && meta.cisco.legs;
  if (legs && typeof legs === 'object') for (const leg of Object.values(legs)) add(leg);
  return hops.slice(0, 4);
}

/**
 * A router moving a call here from a failed logger says so: X-Rec-Takeover: tag=<the call's dialog tag>; from=<logger id>.
 * The new session keeps that tag (the source knows the dialog by it) and is recorded as a continuation.
 */
function takeoverOf(msg) {
  const h = sip.header(msg, 'x-rec-takeover');
  if (!h) return {};
  const p = Object.fromEntries(String(h).split(';').map((x) => x.trim().split('=')).filter((x) => x[0]).map(([k, v]) => [k.toLowerCase(), v]));
  // sess/ver: the SDP origin of the failed logger's answer; the new answer continues it (same session id, next version)
  // planned=1: a planned move (the old logger was put into maintenance), not a failover
  // lcseq: the CSeq of the router's re-INVITE to the source; requests from this logger in the dialog follow it
  return p.tag ? { tag: p.tag, fromLogger: p.from ? Number(p.from) || p.from : null, sess: p.sess || null, ver: Number(p.ver) || 0, at: new Date().toISOString(),
    ...(p.planned === '1' ? { planned: true } : {}), ...(Number(p.lcseq) > 0 ? { lcseq: Number(p.lcseq) } : {}) } : {};
}

/** The rs-metadata XML of a SIP body (multipart or not), or null. */
function metadataXml(msg) {
  if (!msg.body) return null;
  const parts = sip.parseMultipart(sip.header(msg, 'content-type') || '', msg.body);
  const x = parts.find((p) => /^application\/(rs-metadata(\+xml)?|xml)$/i.test(p.type));
  return x ? x.content : null;
}

/**
 * The INVITE a router forwards to another logger to move a call here → there (planned maintenance): the source's
 * INVITE as this logger received it, without the router's Via and X-Rec-* headers, with one more body part
 * (application/x-rec-state+json) carrying what this logger knows of the call by now, so the next logger continues
 * from it: the SIPREC metadata as last updated, every vendor field and its history, and who joined later.
 */
function handoverInvite(s) {
  const text = s.inviteText;
  const sep = text.indexOf('\r\n\r\n');
  const head = text.slice(0, sep).split('\r\n');
  let viaDropped = false;
  const keep = [head[0]];
  let ct = '';
  for (const l of head.slice(1)) {
    if (!viaDropped && /^(via|v)\s*:/i.test(l)) { viaDropped = true; continue; } // the router's own hop
    if (/^(x-rec-takeover|x-rec-source|x-rec-handover|content-length|l)\s*:/i.test(l)) continue;
    if (/^(content-type|c)\s*:/i.test(l)) { ct = l.replace(/^[^:]*:\s*/, ''); continue; }
    keep.push(l);
  }
  const state = JSON.stringify({ siprec: s.meta.siprec || null, parties: s.parties || [], key: s.key, sipCallId: s.meta.sipCallId, startTime: s.meta.startTime,
    split: s.meta.split || null, partStart: s.partStart || s.start, firstStart: s.firstStart || s.start });
  const parts = sip.parseMultipart(ct, text.slice(sep + 4));
  const boundary = `rec${crypto.randomBytes(6).toString('hex')}`;
  const cap = (h) => h.replace(/(^|-)([a-z])/g, (m, a, b) => a + b.toUpperCase());
  const body = [
    ...parts.filter((p) => p.type.toLowerCase() !== 'application/x-rec-state+json').map((p) => `--${boundary}\r\n${Object.entries(p.headers || { 'content-type': p.type }).map(([k, v]) => `${cap(k)}: ${v}`).join('\r\n')}\r\n\r\n${p.content}\r\n`),
    `--${boundary}\r\nContent-Type: application/x-rec-state+json\r\n\r\n${state}\r\n`,
    `--${boundary}--\r\n`,
  ].join('');
  keep.push(`Content-Type: multipart/mixed;boundary=${boundary}`, `Content-Length: ${Buffer.byteLength(body)}`);
  return `${keep.join('\r\n')}\r\n\r\n${body}`;
}

/** Finds the first value of a key (any namespace prefix) anywhere in xml2js output. */
function findKey(obj, name) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const [k, v] of Object.entries(obj)) {
    if (k.replace(/^.*:/, '') === name) return Array.isArray(v) ? v[0] : v;
    const inner = findKey(v, name);
    if (inner !== undefined) return inner;
  }
  return undefined;
}

class Srs {
  /**
   * @param {object} o
   * @param {object} o.cfg  { sipIp, sipPort, tcp, udp, advertiseIp, rtpIp, rtpPortMin, rtpPortMax, allowedSbcAddresses, maxSessions, spoolDir }
   * @param {import('pino').Logger} o.log
   */
  constructor({ cfg, log }) {
    this.cfg = cfg;
    this.log = log;
    this.mode = 'active';      // desired mode from the console (or the local drain flag): active | draining | maintenance
    this.sessions = new Map(); // SIP Call-ID -> session (SIPREC) or leg (Cisco BiB; leg.group is the session)
    this.groups = new Map();   // Cisco "cluster:refci" -> session collecting the near-end and far-end legs
    this.ports = new PortPool(cfg.rtpPortMin, cfg.rtpPortMax);
    this.portCapacity = Math.floor(this.ports.free.length / 2); // SIPREC calls need two RTP ports
    this.setting = new Map();  // Call-IDs whose INVITE is being set up: they count against capacity, and retransmits are absorbed
    // changes every start: a router that placed calls here sees from it that this logger restarted (and lost them)
    this.instance = crypto.randomBytes(6).toString('hex');
    this.tcpConns = new Set();
    fs.mkdirSync(cfg.spoolDir, { recursive: true });
    if (!cfg.allowedSbcAddresses.length) {
      if (cfg.allowAnySource === true) log.warn('no allowed SBC addresses configured — accepting SIPREC from any address (lab only)');
      else log.error('no allowed SBC addresses configured — every call will be refused. Set the allowed addresses in the console (Settings → Recorder), or for a lab set "allowAnySource": true in this node\'s config file');
    }
    if (this.portCapacity < cfg.maxSessions) {
      log.warn({ rtpPortMin: cfg.rtpPortMin, rtpPortMax: cfg.rtpPortMax, portCapacity: this.portCapacity, maxSessions: cfg.maxSessions },
        'the RTP port range holds fewer calls than the session limit — the port range is the real limit');
    }
  }

  /** The most calls this logger takes: the session limit, capped by what the RTP port range can hold. */
  /** Background work (decoding, uploading) waits while calls are being set up: capture comes first. */
  holdBackground() {
    return this.setting.size ? `${this.setting.size} call(s) being set up` : null;
  }

  capacity() {
    return Math.min(this.cfg.maxSessions, this.portCapacity);
  }

  /** "load/limit" for routers (X-Rec-Load on keepalives, answers and refusals): fresher than any heartbeat. */
  loadText(ctx) {
    // calls over the limit that are still being set up are about to be refused (503): they never count against it
    const seen = ctx && ctx.sock ? `;seen=${ctx.sock.newInvites || 0}` : '';
    return `${Math.min(this.load(), this.capacity())}/${this.capacity()}${seen}`;
  }

  /** Calls recording plus calls being set up (what capacity is checked against, and what routers see). */
  load() {
    // a call is in "setting" until its INVITE handling finishes, and already a session once answered: count it once
    let pending = 0;
    // both legs of a Cisco call are one call, and a leg joining a call already recorded here adds none
    const seen = new Set();
    for (const [id, key] of this.setting) {
      if (this.sessions.has(id) || seen.has(key) || (key !== id && this.groups.has(key))) continue;
      seen.add(key);
      pending++;
    }
    return this.activeCalls() + pending;
  }

  /** To-tag for a new dialog. It carries this logger's console id, so any router can route in-dialog requests without state. */
  newToTag() {
    return this.cfg.recorderId ? `L${this.cfg.recorderId}-${sip.newTag()}` : sip.newTag();
  }

  /** Releases the RTP ports and files of a call whose setup failed, and removes its folder if nothing else uses it. */
  abandon(streams, dir) {
    for (const st of streams) {
      if (st.rejected) continue;
      try { st.writer.close(Date.now()); } catch { /* not open */ }
      try { st.sock.close(); } catch { /* closed */ }
      this.ports.give(st.port);
    }
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }

  /**
   * Ends calls whose BYE never arrived: no RTP on any stream for rtpTimeoutSec (unless the call is on hold or paused),
   * or longer than maxCallSec. The recording is closed and uploaded, and the source is sent a BYE (see hangup).
   */
  watchdog() {
    const now = Date.now();
    const idleMs = (this.cfg.rtpTimeoutSec || 0) * 1000;
    const maxMs = (this.cfg.maxCallSec || 0) * 1000;
    for (const s of new Set(this.sessions.values())) {
      if (!s.answered || s.finished || s.ended) continue;
      const start = s.group ? s.group.start : (s.firstStart || s.start); // a split call: from when the call began
      if (maxMs && now - start > maxMs) {
        this.log.warn({ session: s.key, callId: s.callId, minutes: Math.round((now - start) / 60000) }, 'call reached the maximum call length — recording closed');
        this.hangup(s.group || s, `maximum call length reached (${this.cfg.maxCallSec} s)`);
        continue;
      }
      if (!idleMs || s.held) continue;
      const live = s.streams.filter((x) => !x.rejected);
      const last = Math.max(s.answeredAt || 0, s.signalledAt || 0, ...live.map((x) => x.lastRx || 0));
      if (live.length && now - last > idleMs) {
        if (!s.group) s.lastEnd = last; // the recording ends where the audio stopped, not when the timeout fired
        this.log.warn({ session: s.key, callId: s.callId, idleSec: Math.round((now - last) / 1000) }, 'no audio and no signalling — the call ended without a BYE reaching this logger; recording closed');
        this.hangup(s, `no audio for ${this.cfg.rtpTimeoutSec} s (BYE never arrived)`);
      }
    }
  }

  async start() {
    const listen = [];
    if (this.cfg.udp) {
      this.udp = dgram.createSocket('udp4');
      this.udp.on('message', (b, rinfo) => this.onText(b.toString('utf8'), {
        transport: 'udp', remote: rinfo.address, at: Date.now(), send: (t) => this.udp.send(Buffer.from(t), rinfo.port, rinfo.address),
      }));
      await new Promise((res, rej) => { this.udp.once('error', rej); this.udp.bind(this.cfg.sipPort, this.cfg.sipIp, res); });
      listen.push(`udp:${this.cfg.sipIp}:${this.cfg.sipPort}`);
    }
    if (this.cfg.tcp) {
      this.tcp = net.createServer((sock) => this.connection(sock, 'tcp'));
      await new Promise((res, rej) => { this.tcp.once('error', rej); this.tcp.listen(this.cfg.sipPort, this.cfg.sipIp, res); });
      listen.push(`tcp:${this.cfg.sipIp}:${this.cfg.sipPort}`);
    }
    if (this.cfg.tlsPort) {
      // SIP over TLS (sips / transport=tls): CUCM secure SIP trunks and SBCs with TLS to the SRS
      if (!this.cfg.tlsCert || !this.cfg.tlsKey) throw new Error('SIP over TLS needs a certificate and key (tlsCert, tlsKey: PEM files)');
      this.tls = tls.createServer({ cert: fs.readFileSync(this.cfg.tlsCert), key: fs.readFileSync(this.cfg.tlsKey), minVersion: 'TLSv1.2' },
        (sock) => this.connection(sock, 'tls'));
      this.tls.on('tlsClientError', (err, sock) => this.log.warn({ from: sock && (sock.remoteAddress || '').replace(/^::ffff:/, ''), err: err.message }, 'TLS handshake failed'));
      await new Promise((res, rej) => { this.tls.once('error', rej); this.tls.listen(this.cfg.tlsPort, this.cfg.sipIp, res); });
      listen.push(`tls:${this.cfg.sipIp}:${this.cfg.tlsPort}`);
    }
    this.listening = listen.join(' ');
    await this.recoverInterrupted();
    this.watchdogTimer = setInterval(() => { try { this.watchdog(); } catch (err) { this.log.error({ err: err.message }, 'watchdog error'); } }, 5000);
    // long calls cut into recordings of a set length (cfg.split): checked every second, so a cut on the hour is on time
    this.splitTimer = setInterval(() => { try { this.splitDue(); } catch (err) { this.log.error({ err: err.message }, 'split check error'); } }, 1000);
    this.log.info(`SIPREC recorder listening on ${this.listening}, RTP ${this.cfg.rtpPortMin}-${this.cfg.rtpPortMax} (room for ${this.portCapacity} calls), limit ${this.capacity()} calls, no-audio timeout ${this.cfg.rtpTimeoutSec ? `${this.cfg.rtpTimeoutSec} s` : 'off'}, max call ${this.cfg.maxCallSec ? `${this.cfg.maxCallSec} s` : 'off'}`);
  }

  /** A SIP connection (TCP or TLS): messages are framed by Content-Length; replies go back on the same connection. */
  connection(sock, transport) {
    sock.setNoDelay(true);
    sock.setKeepAlive(true, 30000);
    const remote = (sock.remoteAddress || '').replace(/^::ffff:/, '');
    const framer = new sip.StreamFramer((t) => this.onText(t, { transport, remote, send: (r) => { if (!sock.destroyed) sock.write(r); }, sock, at: sock.lastData }));
    sock.on('data', (c) => { sock.lastData = Date.now(); framer.push(c); }); // when it arrived, for messages worked through later
    sock.on('error', () => {});
    this.tcpConns.add(sock);
    sock.on('close', () => this.tcpConns.delete(sock));
  }

  /**
   * Whether the call's own source signals over TLS (the bottom Via: through a router the hop to us is the router's).
   * In-dialog requests come straight to our Contact, so it must then be our TLS address.
   */
  sourceTls(msg) {
    const vias = sip.headers(msg, 'via').flatMap((v) => v.split(/,(?=\s*SIP\/)/));
    const tlsSource = /^\s*SIP\/2\.0\/TLS/i.test(vias[vias.length - 1] || '');
    if (tlsSource && !this.tls && !this.warnedNoTls) {
      this.warnedNoTls = true;
      this.log.warn('a source signals over TLS but SIP over TLS is not set up on this logger — its BYE will be expected over TCP');
    }
    return tlsSource && !!this.tls;
  }

  /** Whether an SDP media line can be recorded under the SRTP policy (cfg.srtp: allow, the default, or require). */
  mediaOk(m) {
    if (srtp.isDtls(m)) return false; // DTLS-SRTP: not used by SBCs or CUCM for recording
    if (srtp.isSecure(m)) return !!srtp.choose(m);
    return this.cfg.srtp !== 'require';
  }

  /**
   * Sets a stream up to decrypt SRTP with the key in the sender's SDP. A new key (re-keying in a re-INVITE) keeps
   * the previous one for packets still in flight.
   */
  secure(st, m) {
    if (!m || !srtp.isSecure(m)) return;
    const c = srtp.choose(m);
    if (!c) return;
    st.proto = m.protocol;
    if (st.crypto && st.crypto.suite === c.suite && st.crypto.key.equals(c.key) && st.crypto.salt.equals(c.salt)) return;
    if (!st.ourCrypto || st.ourCrypto.tag !== c.tag || st.ourCrypto.suite !== c.suite) st.ourCrypto = { tag: c.tag, suite: c.suite, line: srtp.answerLine(c) };
    if (!st.srtpStats) st.srtpStats = { suite: c.suite, decrypted: 0, authFailed: 0, rtcp: 0, rekeys: -1 };
    st.srtpStats.suite = c.suite;
    st.srtpStats.rekeys++;
    st.srtpPrev = st.srtp || null;
    st.crypto = c;
    st.srtp = new srtp.SrtpReceiver(c);
    if (st.writer) st.writer.stats.srtp = st.srtpStats;
  }

  /**
   * Tells a stream's writer its negotiated payload types: needed for dynamic ones (Opus), and so a telephone-event
   * type is never mistaken for audio. For our own offer (CUCM delayed offer) the numbers are the ones we offered.
   */
  bindCodec(st) {
    if (!st.writer) return;
    if (st.payload !== null && st.payload !== undefined && st.codecName) st.writer.map(st.payload, st.codecName);
    if (st.dtmf) st.writer.map(st.dtmf.payload, 'dtmf');
    if (st.delayed && (st.payload === null || st.payload === undefined)) { st.writer.map(111, 'opus'); st.writer.map(101, 'dtmf'); }
  }

  sourceAccess() {
    return { addresses: [...this.cfg.allowedSbcAddresses], allowAny: this.cfg.allowAnySource === true };
  }

  sourceAllowed(ip, access) {
    return allowed(ip, this.cfg.allowedSbcAddresses, this.cfg.allowAnySource) ||
      (!!access && allowed(ip, access.addresses, access.allowAny));
  }

  /** The RTP handler for a stream: SRTP is authenticated and decrypted before the packet reaches the recording. */
  rx(st) {
    return (buf, rinfo) => {
      const ip = (rinfo.address || '').replace(/^::ffff:/, '');
      if (!this.sourceAllowed(ip, st.sourceAccess)) {
        if (st.writer) st.writer.stats.foreign++;
        return;
      }
      st.lastRx = Date.now();
      if (st.srtp) {
        let p = st.srtp.unprotect(buf);
        if (!p && st.srtpPrev && st.srtp.lastError === 'auth') p = st.srtpPrev.unprotect(buf);
        if (!p) { if (st.srtp.lastError === 'rtcp') st.srtpStats.rtcp++; else st.srtpStats.authFailed++; return; }
        st.srtpStats.decrypted++;
        if (st.srtp.rocFound && !st.srtpStats.rocFound) st.srtpStats.rocFound = st.srtp.rocFound;
        st.writer.stats.srtp = st.srtpStats;
        buf = p;
      }
      st.writer.onPacket(buf, rinfo);
    };
  }

  /** The answer to our own offer (CUCM delayed offer) comes in the ACK: its codec and, for SRTP, the sender's key. */
  ackAnswer(s, msg) {
    const part = sip.parseMultipart(sip.header(msg, 'content-type') || 'application/sdp', msg.body).find((p) => p.type.toLowerCase() === 'application/sdp');
    if (!part) return;
    const parsed = transform.parse(part.content);
    const media = parsed.media;
    s.streams.forEach((st, i) => {
      const m = media[i];
      if (!m || st.rejected || !st.delayed) return;
      if (st.payload === null) { const r = codecs.choose(m); if (r) Object.assign(st, { payload: r.pt, codecName: r.name }); }
      if (!st.dtmf) st.dtmf = (m.rtp || []).find((r) => /telephone-event/i.test(r.codec)) || null;
      this.bindCodec(st);
      const ip = mediaAddr(parsed, m);
      if (ip && st.writer) {
        if (s.sourceAdmission && (!addressValid(ip) || ip.includes('/') || !this.sourceAllowed(ip, s.sourceAccess))) {
          this.log.error({ session: s.key, address: ip }, 'delayed-offer media address is not allowed — its audio will be rejected');
        }
        st.expectIp = ip; st.writer.expect(ip, mediaPort(m));
      }
      if (srtp.isSecure(m)) {
        this.secure(st, m);
        if (!st.srtp) this.log.warn({ session: s.key }, 'the answer asks for SRTP with no crypto suite this logger supports — that audio cannot be decrypted');
      } else if (this.cfg.srtp === 'require') {
        this.log.warn({ session: s.key }, 'the answer is unencrypted RTP although this logger requires SRTP');
      }
    });
  }

  onText(text, ctx) {
    let msg;
    try { msg = sip.parseMessage(text); } catch (err) { this.log.warn({ err: err.message }, 'unparseable SIP message'); return; }
    if (msg.method === 'INVITE') msg.raw = text; // kept with the call: a router moving it to another logger forwards it again
    if (!msg.isRequest) {
      // our only requests would be BYE on shutdown — nothing to track
      return;
    }
    const callId = sip.header(msg, 'call-id');
    const s = this.sessions.get(callId);
    const reply = (status, reason, opts = {}) => ctx.send(sip.buildResponse(msg, status, reason,
      { ...opts, extra: [...(opts.extra || []).filter(([k]) => k !== 'X-Rec-Load'), ['X-Rec-Load', this.loadText(ctx)]] }));
    const inDialog = s && this.sameDialog(s, msg);
    const fromOk = this.sourceAllowed(ctx.remote, inDialog && s.sourceAccess);
    try {
      switch (msg.method) {
        case 'INVITE':
          if (s) {
            if (!fromOk) { reply(403, 'Forbidden'); return; }
            if (!inDialog) { reply(481, 'Call/Transaction Does Not Exist'); return; }
            if (s.adding) { reply(100, 'Trying'); return; } // retransmission while new streams are being set up
            this.reinvite(s, msg, reply);
            return;
          }
          if (this.setting.has(callId)) { reply(100, 'Trying'); return; } // retransmission while we are still setting it up
          {
            const admission = sip.header(msg, 'x-rec-admission');
            const vias = sip.headers(msg, 'via').flatMap((v) => v.split(/,(?=\s*SIP\/)/));
            if (!admission && this.cfg.sourceAdmissionEnforced && vias.length > 1 &&
                (this.cfg.sourceAdmissionRouters || []).includes(ctx.remote)) {
              this.log.warn({ callId, from: ctx.remote }, 'router did not provide source admission proof — call refused');
              reply(503, 'Service Unavailable', { extra: [['Retry-After', '5']] });
              return;
            }
            if (admission) {
              const m = /^([a-f0-9]{32});ip=([0-9.]+)$/.exec(admission);
              const leg = parseCiscoLeg(sip.header(msg, 'from'));
              const group = leg && this.groups.get(pairKey(leg));
              if (!m || !addressValid(m[2]) ||
                  !this.sourceAllowed(m[2], group && !group.finished && group.sourceAccess)) {
                this.log.warn({ callId }, 'routed source is not in the current allowlist — call refused');
                reply(503, 'Service Unavailable', { extra: [['Retry-After', '5']] });
                return;
              }
              msg.sourceAdmission = m[1];
            }
          }
          if (ctx.sock) ctx.sock.newInvites = (ctx.sock.newInvites || 0) + 1; // routers work out what is still on its way to us
          { const leg = parseCiscoLeg(sip.header(msg, 'from')); this.setting.set(callId, leg ? pairKey(leg) : callId); } // what it counts as: its call
          this.invite(msg, ctx, reply)
            .catch((err) => { this.log.error({ err: err.message, callId }, 'INVITE failed — call refused, resources released'); reply(503, 'Service Unavailable', { extra: [['Retry-After', '5'], ['X-Rec-Load', this.loadText()]] }); })
            .finally(() => this.setting.delete(callId));
          return;
        case 'ACK':
          if (!fromOk || !inDialog) return; // ACK is not answered
          if (s.pendingOk) { clearTimeout(s.pendingOk); s.pendingOk = null; }
          if (msg.body) this.ackAnswer(s, msg);
          return;
        case 'BYE':
          if (!fromOk) { reply(403, 'Forbidden'); return; }
          if (!inDialog) { reply(481, 'Call/Transaction Does Not Exist'); return; }
          reply(200, 'OK');
          if (sip.header(msg, 'x-rec-discard') && s.takeover) { this.discard(s); return; }
          if (sip.header(msg, 'x-rec-moved')) { this.released(s, msg); return; }
          if (ctx.at) { if (s.group) s.byeAt = ctx.at; else if (!s.lastEnd) s.lastEnd = ctx.at; }
          // BT IPTrade (and other SRCs) put the sessions' stop times in the BYE's metadata
          if (msg.body && !s.group) s.metaPending = this.metadataUpdate(s, msg, 'BYE', true);
          this.finish(s, 'bye');
          return;
        case 'CANCEL':
          if (!fromOk) { reply(403, 'Forbidden'); return; }
          reply(200, 'OK');
          // IPTrade sends CANCEL with BYE metadata, then a BYE: the stop times are kept, the BYE ends the recording
          if (s && !s.group && msg.body && this.sameDialog(s, msg)) s.metaPending = this.metadataUpdate(s, msg, 'CANCEL', true);
          if (s && !s.answered && this.sameDialog(s, msg)) this.finish(s, 'cancelled');
          return;
        case 'UPDATE':
          if (!fromOk) { reply(403, 'Forbidden'); return; }
          if (inDialog) { s.signalledAt = Date.now(); this.refreshTimer(s, msg); reply(200, 'OK', { toTag: s.toTag, extra: s.timerHeaders(msg) }); this.metadataUpdate(s, msg, 'UPDATE'); }
          else reply(481, 'Call/Transaction Does Not Exist');
          return;
        case 'INFO':
          if (sip.header(msg, 'x-rec-handover')) { this.handover(s, msg, ctx, fromOk, reply); return; }
          reply(s ? 200 : 481, s ? 'OK' : 'Call/Transaction Does Not Exist');
          return;
        case 'OPTIONS':
          // keepalive: while draining or in maintenance say "unavailable" so an SBC/CUCM sending to us directly fails over
          if (this.mode !== 'active') reply(503, 'Service Unavailable', { extra: [['Retry-After', '60'], ['X-Rec-Instance', this.instance], ['X-Rec-Load', this.loadText()]] });
          else reply(200, 'OK', { extra: [['Allow', 'INVITE, ACK, BYE, CANCEL, OPTIONS, UPDATE'], ['Supported', 'timer'], ['X-Rec-Instance', this.instance], ['X-Rec-Load', this.loadText()]] });
          return;
        default:
          reply(s ? 200 : 481, s ? 'OK' : 'Call/Transaction Does Not Exist');
      }
    } catch (err) {
      this.log.error({ err: err.message, method: msg.method }, 'SIP handling error');
    }
  }

  async invite(msg, ctx, reply) {
    const callId = sip.header(msg, 'call-id');
    const cisco = parseCiscoLeg(sip.header(msg, 'from'));
    const joining = cisco && this.groups.get(pairKey(cisco));
    const existing = joining && !joining.finished ? joining : null;
    if (!this.sourceAllowed(ctx.remote, existing && existing.sourceAccess)) {
      this.log.warn({ from: ctx.remote, callId }, 'SIPREC INVITE from an address that is not an allowed SBC — rejected');
      reply(403, 'Forbidden');
      return;
    }
    const sourceAccess = existing ? existing.sourceAccess : this.sourceAccess();
    // the second leg of a Cisco call already recorded here is always accepted, even while draining
    if (this.mode !== 'active' && !existing) {
      this.log.info({ callId, mode: this.mode }, 'new call refused — this logger is not in service');
      reply(503, 'Service Unavailable', { extra: [['Retry-After', '60']] });
      return;
    }
    // load() already counts this INVITE (it is in this.setting), so "more than capacity" means no room for it
    if (this.load() > this.capacity() && !existing) { this.refused(callId, 'logger full'); reply(503, 'Service Unavailable', { extra: [['Retry-After', '5'], ['X-Rec-Load', this.loadText()]] }); return; }
    if (cisco) { await this.ciscoLeg(msg, ctx, reply, cisco, sourceAccess); return; }
    const ct = sip.header(msg, 'content-type') || '';
    if (!/multipart\/mixed/i.test(ct)) {
      this.log.warn({ callId, from: ctx.remote }, 'INVITE is neither SIPREC nor a Cisco recording leg — rejected');
      reply(488, 'Not Acceptable Here');
      return;
    }
    reply(100, 'Trying');

    const parts = sip.parseMultipart(ct, msg.body);
    const sdpPart = parts.find((p) => p.type.toLowerCase() === 'application/sdp');
    if (!sdpPart) { reply(488, 'Not Acceptable Here'); return; }
    let parsed = {};
    try {
      parsed = await parseSiprecPayload({ req: { payload: parts.map((p) => ({ type: p.type, content: p.content })) }, logger: quiet });
    } catch (err) {
      this.log.warn({ callId, err: err.message }, 'SIPREC metadata not understood — recording audio anyway');
    }
    const offer = transform.parse(sdpPart.content);
    const recordable = (m) => this.recordable(m);
    if (msg.sourceAdmission && offer.media.some((m) => {
      const ip = mediaAddr(offer, m);
      return recordable(m) && ip && (!addressValid(ip) || ip.includes('/') || !this.sourceAllowed(ip, sourceAccess));
    })) {
      this.log.warn({ callId }, 'offered media address is not allowed — call refused');
      reply(503, 'Service Unavailable', { extra: [['Retry-After', '5']] });
      return;
    }
    const need = offer.media.filter(recordable).length;
    if (!need) {
      if (offer.media.some((m) => m.type === 'audio' && m.port && !this.mediaOk(m))) {
        this.log.warn({ callId, from: ctx.remote, srtp: this.cfg.srtp || 'allow' }, 'call refused (488): its media is not encrypted the way this logger requires, or uses an SRTP suite or DTLS it does not support');
      }
      reply(488, 'Not Acceptable Here');
      return;
    }
    if (this.ports.available() < need) { this.refused(callId, 'no free RTP ports'); reply(503, 'Service Unavailable', { extra: [['Retry-After', '5'], ['X-Rec-Load', this.loadText()]] }); return; }
    const now = Date.now();
    const fromTag = sip.tagOf(sip.header(msg, 'from')) || '';
    const stamp = new Date(now).toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const key = `${stamp}-${crypto.createHash('sha1').update(`${callId}|${fromTag}`).digest('hex').slice(0, 12)}`;
    const dir = path.join(this.cfg.spoolDir, key);

    const metaStreams = parsed.streams || [];
    // vendor extensions (BT IPTrade: user, turret, call type, device …), kept with their history for the whole call
    const snap = ext.snapshot(parsed.recordingData);
    // a planned move from another logger brings what that logger knew of the call by then (handoverInvite)
    let carried = null;
    if (takeoverOf(msg).tag) {
      const p = parts.filter((x) => x.type.toLowerCase() === 'application/x-rec-state+json').pop();
      if (p) { try { carried = JSON.parse(p.content); } catch { carried = null; } }
    }
    const carriedExt = carried && carried.siprec && carried.siprec.ext;
    const vendor = (carriedExt && carriedExt.vendor) || (snap && snap.vendor) || null;
    const s = {
      key, dir, callId, fromTag, toTag: takeoverOf(msg).tag || this.newToTag(), transport: ctx.transport, contactTls: this.sourceTls(msg), start: now, answered: false, version: takeoverOf(msg).ver || 0,
      takeover: takeoverOf(msg).tag ? takeoverOf(msg) : null,
      sessionId: takeoverOf(msg).sess || Date.now(), streams: [], ctx, sourceAccess, sourceAdmission: msg.sourceAdmission,
      inviteText: msg.raw || null,
      parties: carried && Array.isArray(carried.parties) ? carried.parties.slice(0, 16) : undefined,
      // a long call split into parts: the part moved here goes on from where it began (splitDue)
      partStart: carried && Number(carried.partStart) ? Number(carried.partStart) : undefined,
      firstStart: carried && Number(carried.firstStart) ? Number(carried.firstStart) : undefined,
    };
    // BT IPTrade mixed mode: one stream carries every party of the turret's calls
    const mixed = vendor === 'iptrade' && need === 1;
    s.dlg = dialogOf(msg, ctx, s.toTag);
    if (takeoverOf(msg).lcseq) s.dlg.cseq = takeoverOf(msg).lcseq;
    try {
      await yieldToIo();
      fs.mkdirSync(dir, { recursive: true });
      let audioIndex = 0;
      for (const m of offer.media) {
        if (!recordable(m)) { s.streams.push({ rejected: true, media: m }); continue; }
        const label = String(m.label || audioIndex + 1);
        const meta = metaStreams.find((x) => x.label === label) || {};
        const rtp = codecs.choose(m);
        const { port, sock } = await this.ports.take(this.cfg.rtpIp);
        const file = `stream-${label.replace(/[^A-Za-z0-9_-]/g, '_')}.wav`;
        const st = {
          label, file, port, sock, media: m, payload: rtp.pt, codecName: rtp.name, inactive: m.direction === 'inactive',
          sourceAccess,
          role: mixed ? 'mixed' : audioIndex === 0 ? 'local' : 'remote', aor: meta.aor || null, name: meta.name || null,
          dtmf: (m.rtp || []).find((r) => /telephone-event/i.test(r.codec)),
        };
        s.streams.push(st); // pushed before the writer exists, so a failure below still releases the port
        st.writer = new StreamWriter({ file: path.join(dir, file), sessionStart: now, expectFrom: mediaAddr(offer, m), expectPort: mediaPort(m), asyncHash: true });
        this.secure(st, m);
        this.bindCodec(st);
        sock.on('message', this.rx(st));
        audioIndex++;
      }
    } catch (err) {
      this.abandon(s.streams, dir);
      throw err;
    }

    const sipSessionId = findKey(parsed.recordingData, 'sipSessionID');
    let siprec = {
      recordingSessionId: parsed.recordingSessionId || null,
      caller: parsed.caller || null,
      callee: parsed.callee || null,
      streams: metaStreams,
    };
    if (carried && carried.siprec && typeof carried.siprec === 'object') {
      // continue from what the previous logger knew; its change history stays with its own segment
      siprec = { ...carried.siprec, ...(carriedExt ? { ext: { ...carriedExt, history: [], historyOmitted: 0, continuedFrom: carried.key || null } } : {}) };
    } else if (snap && (vendor || ext.hasExtensions(snap))) {
      siprec.ext = ext.merge(null, snap, { atMs: 0, method: 'INVITE' }).state;
    }
    if (siprec.ext) siprec.mode = mixed ? 'mixed' : 'separated';
    s.lastMetadata = metadataXml(msg);
    const btSum = siprec.ext ? ext.summarize(siprec.ext, { mode: siprec.mode }) : null;
    s.meta = {
      sessionKey: key,
      siprecCallId: callId,
      sipCallId: (carried && carried.sipCallId) || parsed.originalCallId || (typeof sipSessionId === 'string' ? sipSessionId : null) || callId,
      startTime: new Date(now).toISOString(),
      sbc: ctx.remote,
      sourceIntegrationId: Number(sip.header(msg, 'x-rec-source')) || null,
      signalling: signalling(msg, ctx),
      ...(takeoverOf(msg).tag ? { takeover: takeoverOf(msg) } : {}),
      // BT IPTrade: the call direction and the turret's call id (the recording's call reference)
      ...(siprec.ext && ext.direction(siprec.ext) ? { direction: ext.direction(siprec.ext) } : {}),
      ...(btSum && btSum.bt_call_id ? { callRef: btSum.bt_call_id } : {}),
      ...(carried && carried.split ? { split: carried.split } : {}),
      siprec,
      // which file is which stream: a restart mid-call recovers each stream's label and side from this
      streamFiles: this.streamFiles(s),
    };
    try {
      await writeJsonAtomicAsync(path.join(dir, 'meta.json'), s.meta); // lets a crash be recovered
    } catch (err) {
      this.abandon(s.streams, dir);
      throw err;
    }
    s.timerHeaders = (req) => {
      const se = sip.header(req, 'session-expires');
      return [['Contact', this.contact(s)], ['Supported', 'timer'], ...(se ? [['Session-Expires', `${parseInt(se, 10)};refresher=uac`]] : [])];
    };
    this.sessions.set(callId, s);
    this.refreshTimer(s, msg);
    this.answer(s, msg, reply);
    this.answered(s);
    s.answered = true;
    s.answeredAt = Date.now();
    this.setHeld(s, s.streams.filter((x) => !x.rejected).every((x) => x.inactive));
    this.log.info({ session: key, callId, from: ctx.remote, streams: s.streams.filter((x) => !x.rejected).map((x) => `${x.label}:${x.port}`) }, 'recording started');
  }

  /**
   * Long calls (open speaker lines left up all day) are cut into recordings of a set length: cfg.split =
   * { minutes, scope: 'all' | 'speaker', align }. align: cuts fall on the clock (every 60 min = on the hour, logger
   * local time), so the first part may be shorter. speaker: only calls on a loudspeaker (BT IPTrade DeviceID 10/11).
   * The source notices nothing: same dialog, same ports. SIPREC calls only (a Cisco BiB call stays one recording).
   */
  splitDue() {
    const sp = this.cfg.split;
    if (!sp || !(sp.minutes > 0)) return;
    const len = sp.minutes * 60000;
    const now = Date.now();
    for (const s of new Set(this.sessions.values())) {
      if (s.group || s.legs || s.cisco || !s.answered || s.finished || s.handover || !s.meta) continue;
      const partStart = s.partStart || s.start; // a part moved here from another logger began there
      const age = now - partStart;
      if (age < (this.cfg.splitMinPartMs === undefined ? 60000 : this.cfg.splitMinPartMs)) continue; // never a part shorter than a minute
      let due = age >= len;
      if (sp.align) {
        const off = new Date(partStart).getTimezoneOffset() * 60000; // local clock
        const next = (Math.floor((partStart - off) / len) + 1) * len + off;
        due = now >= next;
      }
      if (!due) continue;
      if (sp.scope === 'speaker' && !onSpeaker(s)) continue;
      this.split(s, now);
    }
  }

  /**
   * Ends this recording at `at` and goes on recording the call as the next one, without a gap: each stream gets a
   * new writer in a new spool folder before the old one is closed (padded to the cut), on the same socket.
   */
  split(s, at = Date.now()) {
    const live = s.streams.filter((x) => !x.rejected && x.writer);
    if (!live.length) return;
    const n = (s.meta.split && s.meta.split.index) || 1;
    const stamp = new Date(at).toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const key = `${stamp}-${crypto.createHash('sha1').update(`${s.callId}|${s.fromTag}|${n + 1}`).digest('hex').slice(0, 12)}`;
    const dir = path.join(this.cfg.spoolDir, key);
    try { fs.mkdirSync(dir, { recursive: true }); } catch (err) { this.log.error({ session: s.key, err: err.message }, 'could not start the next part of a long call — it carries on as one recording'); return; }
    const old = { key: s.key, dir: s.dir, start: s.start, heldMs: this.heldTotal(s, at), meta: s.meta, entries: [] };
    for (const st of live) {
      const w = st.writer;
      st.writer = new StreamWriter({ file: path.join(dir, st.file), sessionStart: at, expectFrom: w.expectFrom, expectPort: w.expectPort, asyncHash: true });
      this.bindCodec(st);
      try { w.close(at); old.entries.push({ st, w }); } catch (err) { this.log.error({ session: s.key, stream: st.label, err: err.message }, 'closing a part of a long call failed'); }
    }
    const every = (this.cfg.split && this.cfg.split.minutes) || null;
    const meta = { ...old.meta, split: { ...(old.meta.split || {}), index: n, every, next: key } };
    // the next part: the same call, carrying what is known of it (its vendor fields start a new change history)
    const sr = old.meta.siprec ? { ...old.meta.siprec, ...(old.meta.siprec.ext ? { ext: { ...old.meta.siprec.ext, history: [], historyOmitted: 0 } } : {}) } : old.meta.siprec;
    const next = { ...old.meta, sessionKey: key, startTime: new Date(at).toISOString(), siprec: sr, split: { index: n + 1, every, prev: old.key } };
    delete next.takeover; delete next.movedTo; // those belong to the part they happened in
    Object.assign(s, { key, dir, start: at, partStart: at, firstStart: s.firstStart || old.start, heldMs: 0, heldSince: s.held ? at : null, meta: next });
    s.meta.streamFiles = this.streamFiles(s);
    writeJsonAtomicAsync(path.join(dir, 'meta.json'), s.meta).catch((err) => this.log.error({ session: key, err: err.message }, 'writing meta.json failed'));
    this.writeSession({ ...s, meta }, { meta, dir: old.dir, entries: old.entries, end: at, reason: 'split', heldMs: () => old.heldMs })
      .catch((err) => this.log.error({ session: old.key, err: err.message }, 'finishing a part of a long call failed'));
    this.log.info({ session: old.key, next: key, part: n, minutes: Math.round((at - old.start) / 60000) }, 'long call: this part is finished and queued for upload; the call carries on as the next recording');
  }

  /** Logs refused INVITEs at most once per 10 s with a count, so an overload doesn't flood the log. */
  refused(callId, why) {
    const now = Date.now();
    this.refusedCount = (this.refusedCount || 0) + 1;
    if (!this.refusedAt || now - this.refusedAt > 10000) {
      this.log.warn({ callId, why, refusedSinceLast: this.refusedCount, load: this.load(), capacity: this.capacity(), freePorts: this.ports.available() },
        'new call refused (503) — the router places it on another logger');
      this.refusedAt = now;
      this.refusedCount = 0;
    }
  }

  contact(s) {
    if (s.contactTls) return `<sip:recorder@${this.cfg.advertiseIp}:${this.cfg.tlsPort};transport=tls>`;
    return `<sip:recorder@${this.cfg.advertiseIp}:${this.cfg.sipPort}${s.transport === 'tcp' ? ';transport=tcp' : ''}>`;
  }

  /** Number of calls being recorded (a Cisco call is two legs but one call). */
  /** Calls being recorded right now (for the console's live view): one entry per recording, Cisco legs combined. */
  liveCalls(limit = 1000) {
    const out = [];
    for (const s of new Set([...this.sessions.values()].map((v) => v.group || v))) {
      if (s.finished || !s.meta) continue;
      const st = (s.streams || []).filter((x) => !x.rejected).sort((a, b) => (a.role === 'local' ? -1 : 1) - (b.role === 'local' ? -1 : 1));
      const local = st.find((x) => x.role === 'local');
      const remote = st.find((x) => x.role === 'remote');
      out.push({
        key: s.key,
        kind: s.cisco ? 'cisco' : 'siprec',
        startTime: s.meta.startTime,
        localParty: s.cisco ? (s.meta.cisco.nearAddr || null) : (local && (local.name || local.aor)) || null,
        remoteParty: s.cisco ? (s.meta.cisco.farAddr || null) : (remote && (remote.name || remote.aor)) || null,
        identities: s.cisco ? ciscoIdentities(s.meta.cisco) : [...ext.identities(s.meta.siprec && s.meta.siprec.ext), ...st.flatMap((x) => identitiesFromAor(x.aor))].slice(0, 8),
        sourceIntegrationId: s.meta.sourceIntegrationId || null,
        streams: st.length,
        routers: routerHops(s.meta),
        callIds: s.legs ? [...s.legs.keys()] : [s.callId],
      });
      if (out.length >= limit) break;
    }
    return out;
  }

  activeCalls() {
    return new Set([...this.sessions.values()].map((v) => v.group || v)).size;
  }

  /**
   * One leg of a Cisco BiB recording. The first leg creates the session; the second (same cluster + x-refci)
   * joins it, so near end and far end end up as two time-aligned streams of one recording.
   */
  async ciscoLeg(msg, ctx, reply, c, sourceAccess) {
    reply(100, 'Trying');
    const callId = sip.header(msg, 'call-id');
    const gkey = pairKey(c); // both legs share it, however CUCM numbers them
    const now = Date.now();
    const sdpPart = msg.body ? sip.parseMultipart(sip.header(msg, 'content-type') || 'application/sdp', msg.body).find((p) => p.type.toLowerCase() === 'application/sdp') : null;
    const parsedOffer = sdpPart ? transform.parse(sdpPart.content) : null;
    const offer = parsedOffer ? parsedOffer.media.find((m) => m.type === 'audio') : null;
    const rtp = offer ? codecs.choose(offer) : null;
    const offerIp = mediaAddr(parsedOffer, offer);
    if (msg.sourceAdmission && offerIp && (!addressValid(offerIp) || offerIp.includes('/') || !this.sourceAllowed(offerIp, sourceAccess))) {
      this.log.warn({ callId, address: offerIp }, 'Cisco offered media address is not allowed — leg refused');
      reply(503, 'Service Unavailable', { extra: [['Retry-After', '5']] });
      return;
    }
    if (offer && (!rtp || !this.mediaOk(offer))) { if (rtp) this.log.warn({ callId, srtp: this.cfg.srtp || 'allow' }, 'Cisco leg refused (488): SRTP policy'); reply(488, 'Not Acceptable Here'); return; }
    if (!this.ports.available()) { this.refused(callId, 'no free RTP ports'); reply(503, 'Service Unavailable', { extra: [['Retry-After', '5'], ['X-Rec-Load', this.loadText()]] }); return; }
    let g = this.groups.get(gkey);
    if (!g || g.finished) {
      const stamp = new Date(now).toISOString().replace(/[-:T]/g, '').slice(0, 14);
      const key = `${stamp}-${crypto.createHash('sha1').update(`cisco|${gkey}|${now}`).digest('hex').slice(0, 12)}`;
      const dir = path.join(this.cfg.spoolDir, key);
      fs.mkdirSync(dir, { recursive: true });
      g = {
        key, dir, start: now, streams: [], legs: new Map(), cisco: c, callId: `cisco:${gkey}`,
        sourceAccess,
        meta: {
          sessionKey: key, siprecCallId: callId, sipCallId: `${c.cluster || 'cucm'}:${c.refci}`, startTime: new Date(now).toISOString(),
          sbc: ctx.remote, source: 'cisco-bib', siprec: null, cisco: { ...c, leg: undefined },
          ...(takeoverOf(msg).tag ? { takeover: takeoverOf(msg) } : {}),
          sourceIntegrationId: Number(sip.header(msg, 'x-rec-source')) || null,
        },
      };
      this.groups.set(gkey, g);
    }
    const near = c.leg === 'near';
    const label = near ? '1' : '2';
    if (g.streams.some((x) => x.label === label)) { reply(486, 'Busy Here'); this.log.warn({ gkey, leg: c.leg }, 'duplicate Cisco recording leg — rejected'); return; }
    // far-end details are best taken from whichever leg carries them
    for (const k of ['nearDevice', 'nearAddr', 'farDevice', 'farAddr', 'farRefci']) if (!g.meta.cisco[k] && c[k]) g.meta.cisco[k] = c[k];
    if (c.leg === 'near') {
      // the near-end leg's references are the recorded phone's (what CDRs are matched on), whichever leg came first
      Object.assign(g.meta.cisco, { refci: c.refci, farRefci: c.farRefci || g.meta.cisco.farRefci });
      g.meta.sipCallId = `${c.cluster || 'cucm'}:${c.refci}`;
    }
    // each leg's own SIP details (Call-ID, every x- parameter, Cisco-Guid, Session-ID, identity and transfer headers, SDP)
    g.meta.cisco.legs = { ...(g.meta.cisco.legs || {}), [c.leg]: signalling(msg, ctx) };

    const file = `stream-${label}.wav`;
    const addr = near ? g.meta.cisco.nearAddr : g.meta.cisco.farAddr;
    const stream = {
      label, file, media: offer || { type: 'audio' }, payload: rtp ? rtp.pt : null, codecName: rtp ? rtp.name : null, delayed: !offer, inactive: !!offer && offer.direction === 'inactive',
      sourceAccess,
      role: near ? 'local' : 'remote', aor: addr ? `sip:${addr}@cucm` : null, name: near ? g.meta.cisco.nearDevice : g.meta.cisco.farDevice,
      dtmf: offer ? (offer.rtp || []).find((r) => /telephone-event/i.test(r.codec)) : null,
    };
    g.streams.push(stream); // reserves the label at once, so a retransmitted or duplicate leg is refused while we set this one up
    try {
      const { port, sock } = await this.ports.take(this.cfg.rtpIp);
      Object.assign(stream, { port, sock });
      await yieldToIo();
      stream.writer = new StreamWriter({ file: path.join(g.dir, file), sessionStart: g.start, expectFrom: offerIp, expectPort: mediaPort(offer), asyncHash: true });
      this.secure(stream, offer);
      this.bindCodec(stream);
      sock.on('message', this.rx(stream));
      await writeJsonAtomicAsync(path.join(g.dir, 'meta.json'), g.meta);
    } catch (err) {
      // release this leg; drop the whole session if it was the only leg
      g.streams = g.streams.filter((x) => x !== stream);
      const alone = !g.streams.length && !g.legs.size;
      this.abandon(stream.sock ? [stream] : [], alone ? g.dir : null);
      if (alone) { g.finished = true; this.groups.delete(gkey); }
      throw err;
    }
    const port = stream.port;
    const leg = {
      group: g, key: g.key, callId, fromTag: sip.tagOf(sip.header(msg, 'from')) || '', toTag: takeoverOf(msg).tag || this.newToTag(), transport: ctx.transport, contactTls: this.sourceTls(msg), streams: [stream], sessionId: takeoverOf(msg).sess || now, version: takeoverOf(msg).ver || 0,
      sourceAccess, sourceAdmission: msg.sourceAdmission,
      takeover: takeoverOf(msg).tag ? takeoverOf(msg) : null,
      timerHeaders: (req) => {
        const se = sip.header(req, 'session-expires');
        return [['Contact', this.contact(leg)], ['Supported', 'timer'], ...(se ? [['Session-Expires', `${parseInt(se, 10)};refresher=uac`]] : [])];
      },
    };
    leg.dlg = dialogOf(msg, ctx, leg.toTag);
    if (takeoverOf(msg).lcseq) leg.dlg.cseq = takeoverOf(msg).lcseq; // after the router's re-INVITE to CUCM
    g.legs.set(callId, leg);
    this.sessions.set(callId, leg);
    clearTimeout(g.finishTimer);
    this.refreshTimer(leg, msg);
    this.answer(leg, msg, reply);
    this.answered(leg);
    leg.answered = true;
    leg.answeredAt = Date.now();
    this.setHeld(leg, stream.inactive);
    this.log.info({ session: g.key, cucm: gkey, leg: c.leg, ext: addr, delayedOffer: !offer, port }, `Cisco BiB ${c.leg}-end leg started`);
  }

  /** A Cisco leg ended: the session closes once both legs have ended (or shortly after, if the other never came). */
  endLeg(leg, reason) {
    if (leg.ended) return;
    leg.ended = true;
    this.sessions.delete(leg.callId);
    clearTimeout(leg.expiry);
    clearTimeout(leg.pendingOk);
    const g = leg.group;
    g.lastReason = reason;
    if (!endedBySource(reason)) g.unclean = true; // that leg's source may still be sending: the ports rest (finish)
    g.lastEnd = leg.byeAt || Date.now(); // the BYE's arrival when there was one
    const open = [...g.legs.values()].some((l) => !l.ended);
    clearTimeout(g.finishTimer);
    if (!open) g.finishTimer = setTimeout(() => this.finish(g, g.lastReason), g.legs.size < 2 ? 5000 : 500);
  }

  /** Marks when each stream was answered: call quality counts the audio expected from then (see quality.js). */
  answered(s) {
    const start = s.group ? s.group.start : s.start;
    for (const st of s.streams) if (st.writer && !st.writer.answeredMarked) { st.writer.answeredMarked = true; st.writer.stats.joinMs = Math.max(st.writer.stats.joinMs || 0, Date.now() - start); }
  }

  /** 200 OK with a recvonly answer (inactive mirrored); retransmitted on UDP until ACK. */
  answer(s, msg, reply) {
    const offered = (() => {
      const part = sip.parseMultipart(sip.header(msg, 'content-type') || '', msg.body).find((p) => p.type.toLowerCase() === 'application/sdp');
      return part ? transform.parse(part.content).media : [];
    })();
    s.version++;
    const ip = this.cfg.advertiseIp;
    const lines = ['v=0', `o=recorder ${s.sessionId} ${s.version} IN IP4 ${ip}`, 's=SIPREC recorder', `c=IN IP4 ${ip}`, 't=0 0'];
    s.streams.forEach((st, i) => {
      const om = offered[i] || st.media;
      if (st.rejected) { lines.push(`m=${om.type || 'audio'} 0 ${om.protocol || 'RTP/AVP'} ${String(om.payloads || '0').split(' ')[0]}`); return; }
      if (st.delayed && !offered[i]) {
        // delayed offer (no SDP in the INVITE, common for CUCM recording trunks): we offer, the answer comes in the ACK
        const req = this.cfg.srtp === 'require';
        if (req && !st.offerCrypto) st.offerCrypto = srtp.offerLines();
        lines.push(`m=audio ${st.port} ${req ? 'RTP/SAVP' : 'RTP/AVP'} 0 8 9 18 111 101`, ...(req ? st.offerCrypto : []), 'a=rtpmap:0 PCMU/8000', 'a=rtpmap:8 PCMA/8000', 'a=rtpmap:9 G722/8000',
          'a=rtpmap:18 G729/8000', 'a=fmtp:18 annexb=no', 'a=rtpmap:111 opus/48000/2', 'a=rtpmap:101 telephone-event/8000', 'a=fmtp:101 0-15', 'a=ptime:20', 'a=recvonly');
        return;
      }
      if (offered[i]) this.secure(st, om); // first SDP, or new keys, in a re-INVITE
      if (st.payload === null) { // first SDP arrived in a re-INVITE
        const r = codecs.choose(om);
        Object.assign(st, { payload: r ? r.pt : 0, codecName: r ? r.name : 'pcmu' });
        if (!st.dtmf) st.dtmf = (om.rtp || []).find((x) => /telephone-event/i.test(x.codec)) || null;
        this.bindCodec(st);
      }
      const pts = [st.payload, ...(st.dtmf ? [st.dtmf.payload] : [])];
      const cd = codecs.CODECS[st.codecName] || codecs.BY_PT[st.payload] || codecs.CODECS.pcmu;
      lines.push(`m=audio ${st.port} ${st.crypto ? st.proto : 'RTP/AVP'} ${pts.join(' ')}`, `a=rtpmap:${st.payload} ${cd.rtpmap}`);
      if (st.crypto) lines.push(st.ourCrypto.line);
      if (cd.fmtp) lines.push(`a=fmtp:${st.payload} ${cd.fmtp}`);
      if (st.dtmf) lines.push(`a=rtpmap:${st.dtmf.payload} telephone-event/${st.dtmf.rate || 8000}`);
      lines.push(`a=label:${st.label}`, om.direction === 'inactive' ? 'a=inactive' : 'a=recvonly');
    });
    // media lines added in a re-INVITE that are not recorded (a Cisco leg, or no port for them): declined, so the
    // answer still has a line for every line offered
    for (let i = s.streams.length; i < offered.length; i++) {
      const om = offered[i];
      lines.push(`m=${om.type || 'audio'} 0 ${om.protocol || 'RTP/AVP'} ${String(om.payloads || '0').split(' ')[0]}`);
    }
    const resp = { toTag: s.toTag, extra: [...s.timerHeaders(msg), ['X-Rec-Instance', this.instance], ['X-Rec-Load', this.loadText()],
      ...(s.sourceAdmission ? [['X-Rec-Admission', s.sourceAdmission]] : []), ['Content-Type', 'application/sdp']], body: `${lines.join('\r\n')}\r\n` };
    reply(200, 'OK', resp);
    if (s.transport === 'udp') {
      let wait = T1;
      const again = () => { if (!s.pendingOk || wait > 32000) return; reply(200, 'OK', resp); wait *= 2; s.pendingOk = setTimeout(again, wait); };
      clearTimeout(s.pendingOk);
      s.pendingOk = setTimeout(again, wait);
    }
  }

  /**
   * A re-INVITE within a call: a session refresh, hold or resume, a new media address, new SRTP keys, and for SIPREC
   * also new metadata (who is on the call now) and new media lines (a party's stream added mid-call).
   */
  reinvite(s, msg, reply) {
    this.refreshTimer(s, msg);
    s.signalledAt = Date.now();
    const parts = msg.body ? sip.parseMultipart(sip.header(msg, 'content-type') || '', msg.body) : [];
    const sdp = parts.find((p) => p.type.toLowerCase() === 'application/sdp');
    let offer = null;
    try { offer = sdp ? transform.parse(sdp.content) : null; } catch { /* answered from what we hold */ }
    const go = () => {
      this.answer(s, msg, reply);
      this.answered(s);
      const contact = sip.uriOf(sip.header(msg, 'contact') || '');
      if (contact && s.dlg) s.dlg.target = contact; // a re-INVITE may move the source's Contact
      let held = false;
      if (offer) {
        const audio = (offer.media || []).filter((m) => m.type === 'audio' && m.port);
        held = audio.length ? audio.every((m) => m.direction === 'inactive') : offer.media.some((m) => m.direction === 'inactive');
        s.streams.forEach((st, i) => {
          if (st.rejected || !st.writer) return;
          const m = (offer.media || [])[i] || st.media; // media lines keep their position for the whole call
          const ip = mediaAddr(offer, m);
          if (ip) { st.expectIp = ip; st.writer.expect(ip, mediaPort(m)); }
        });
        this.setHeld(s, held);
      }
      this.log.info({ session: s.key, held }, held ? 'call on hold (recording continues, gap filled with silence)' : 're-INVITE / refresh');
      this.metadataUpdate(s, msg);
    };
    // media lines we hold no stream for yet (SIPREC only: a Cisco leg is one stream; extra lines are declined)
    if (!offer || s.group || (offer.media || []).length <= s.streams.length) { go(); return; }
    s.adding = true;
    this.addStreams(s, offer)
      .catch((err) => this.log.error({ session: s.key, err: err.message }, 'setting up streams added in a re-INVITE failed — they are declined'))
      .finally(() => {
        s.adding = false;
        if (s.finished) { reply(481, 'Call/Transaction Does Not Exist'); return; } // the call ended meanwhile
        try { go(); } catch (err) { this.log.error({ session: s.key, err: err.message }, 're-INVITE failed'); reply(500, 'Server Error'); }
      });
  }

  /** Whether a media line is one this logger records: audio in a codec it accepts, within the SRTP policy. */
  recordable(m) {
    return m.type === 'audio' && !!m.port && !!codecs.choose(m) && this.mediaOk(m);
  }

  /** Which file is which stream (kept in meta.json for recovery after a restart). */
  streamFiles(s) {
    return Object.fromEntries(s.streams.filter((x) => !x.rejected && x.file).map((x) => [x.file, { label: x.label, role: x.role }]));
  }

  /**
   * Media lines a re-INVITE added to a SIPREC call: each recordable one gets a port and a file of its own, on the
   * call's timeline (silence up to the moment it joined). One that cannot be set up is declined, never the call.
   */
  async addStreams(s, offer) {
    for (let i = s.streams.length; i < offer.media.length; i++) {
      const m = offer.media[i];
      if (!this.recordable(m)) { s.streams.push({ rejected: true, media: m }); continue; }
      let taken = null;
      try {
        taken = await this.ports.take(this.cfg.rtpIp);
        if (s.finished) { try { taken.sock.close(); } catch { /* closed */ } this.ports.give(taken.port); return; }
        const audioIndex = s.streams.filter((x) => !x.rejected).length;
        let label = String(m.label || audioIndex + 1);
        if (s.streams.some((x) => !x.rejected && x.label === label)) label = `${label}-${i + 1}`; // labels are unique within a call
        const rtp = codecs.choose(m);
        const file = `stream-${label.replace(/[^A-Za-z0-9_-]/g, '_')}.wav`;
        const meta = ((s.meta.siprec && s.meta.siprec.streams) || []).find((x) => x.label === label) || {};
        const st = {
          label, file, port: taken.port, sock: taken.sock, media: m, payload: rtp.pt, codecName: rtp.name, inactive: m.direction === 'inactive',
          sourceAccess: s.sourceAccess,
          role: 'remote', aor: meta.aor || null, name: meta.name || null, addedAt: new Date().toISOString(),
          dtmf: (m.rtp || []).find((r) => /telephone-event/i.test(r.codec)),
        };
        st.writer = new StreamWriter({ file: path.join(s.dir, file), sessionStart: s.start, expectFrom: mediaAddr(offer, m), expectPort: mediaPort(m), asyncHash: true });
        this.secure(st, m);
        this.bindCodec(st);
        taken.sock.on('message', this.rx(st));
        s.streams.push(st);
        this.log.info({ session: s.key, stream: label, port: taken.port }, 'stream added to the call by a re-INVITE — recording it');
      } catch (err) {
        if (taken) { try { taken.sock.close(); } catch { /* closed */ } this.ports.give(taken.port); }
        s.streams.push({ rejected: true, media: m });
        this.log.error({ session: s.key, err: err.message }, 'a stream added by a re-INVITE could not be set up — declined, not recorded');
      }
    }
    s.meta.streamFiles = this.streamFiles(s);
    await writeJsonAtomicAsync(path.join(s.dir, 'meta.json'), s.meta).catch(() => {});
  }

  /**
   * SIPREC metadata sent during the call (in a re-INVITE or UPDATE): a transfer, a party joining or leaving.
   * What the call started with stays as it is (meta.siprec.caller / callee / streams); each change is added to
   * meta.siprec.updates with its time, a stream that had no party gets the one now named, and everyone named
   * later is added to the recording's identities, so the people who joined are matched to it as well.
   */
  async metadataUpdate(s, msg, method = 'UPDATE', closing = false) {
    if (s.group || (s.finished && !closing) || !s.meta || !s.meta.siprec || !msg.body) return;
    try {
      const parts = sip.parseMultipart(sip.header(msg, 'content-type') || '', msg.body);
      const xml = parts.filter((p) => /^application\/(rs-metadata(\+xml)?|xml)$/i.test(p.type));
      if (!xml.length) return;
      const sr = s.meta.siprec;
      // vendor extensions first: a partial body (a BYE's stop times) is not a full RFC 7865 document
      let extChanged = false;
      for (const p of xml) {
        const snap = ext.snapshot(await xmlData(p.content));
        if (!snap || (!sr.ext && !snap.vendor && !ext.hasExtensions(snap))) continue;
        const m = ext.merge(sr.ext || null, snap, { atMs: Date.now() - s.start, method });
        sr.ext = m.state;
        if (!sr.mode) sr.mode = s.streams.filter((x) => !x.rejected).length === 1 && m.state.vendor === 'iptrade' ? 'mixed' : 'separated';
        extChanged = extChanged || m.changed;
      }
      if (!closing) s.lastMetadata = xml[0].content;
      if (extChanged) {
        const d = ext.direction(sr.ext);
        if (d && !s.meta.direction) s.meta.direction = d;
        const sum = ext.summarize(sr.ext, { mode: sr.mode });
        if (sum && sum.bt_call_id && !s.meta.callRef) s.meta.callRef = sum.bt_call_id;
      }
      // participants and streams (who is on the call): only from a complete document
      let parsed = {};
      try {
        // the parser wants an SDP beside the metadata; only the metadata is used here
        parsed = await parseSiprecPayload({
          req: { payload: [{ type: 'application/sdp', content: 'v=0\r\nm=audio 9 RTP/AVP 0\r\nm=audio 9 RTP/AVP 0' }, ...xml.map((p) => ({ type: p.type, content: p.content }))] },
          logger: quiet,
        });
      } catch { parsed = {}; }
      if ((s.finished && !closing) || !parsed.recordingData) {
        if (extChanged) {
          if (!s.finished) await writeJsonAtomicAsync(path.join(s.dir, 'meta.json'), s.meta);
          this.log.info({ session: s.key, method }, 'call metadata (vendor fields) changed during the call — kept with the recording');
        }
        return;
      }
      const now = { caller: parsed.caller || null, callee: parsed.callee || null, streams: parsed.streams || [] };
      const sig = JSON.stringify(now);
      if (s.metaSig === undefined) s.metaSig = JSON.stringify({ caller: sr.caller, callee: sr.callee, streams: sr.streams });
      if (sig === s.metaSig) { // the same parties again (a refresh, a hold, or only vendor fields changed)
        if (extChanged) {
          if (!s.finished) await writeJsonAtomicAsync(path.join(s.dir, 'meta.json'), s.meta);
          this.log.info({ session: s.key, method }, 'call metadata (vendor fields) changed during the call — kept with the recording');
        }
        return;
      }
      s.metaSig = sig;
      sr.updates = sr.updates || [];
      if (sr.updates.length < 50) sr.updates.push({ at: new Date().toISOString(), atMs: Date.now() - s.start, ...now });
      else sr.updatesOmitted = (sr.updatesOmitted || 0) + 1;
      s.parties = s.parties || [];
      for (const m of now.streams) {
        if (!m.aor) continue;
        const st = s.streams.find((x) => !x.rejected && x.label === m.label);
        if (st && !st.aor) { st.aor = m.aor; st.name = m.name || st.name || null; }
        else if (!st || st.aor !== m.aor) { if (!s.parties.includes(m.aor) && s.parties.length < 16) s.parties.push(m.aor); }
      }
      if (!s.finished) await writeJsonAtomicAsync(path.join(s.dir, 'meta.json'), s.meta);
      this.log.info({ session: s.key, parties: now.streams.map((x) => x.aor).filter(Boolean) }, 'call metadata changed during the call — kept with the recording');
    } catch (err) {
      this.log.warn({ session: s.key, err: err.message }, 'metadata sent during the call not understood — the recording continues with what it had');
    }
  }

  /**
   * A SIPREC recording's identities: vendor identities first (BT IPTrade: the logged-in user, then the turret — they
   * say whose call it is), then its streams' parties, the local side first, then anyone named later in the call.
   */
  identitiesOf(s, streams) {
    const seen = new Set();
    return [
      ...ext.identities(s.meta && s.meta.siprec && s.meta.siprec.ext),
      ...[...streams].sort((a, b) => (a.role === 'local' ? -1 : 1) - (b.role === 'local' ? -1 : 1)).flatMap((x) => identitiesFromAor(x.aor)),
      ...(s.parties || []).flatMap((aor) => identitiesFromAor(aor)),
    ].filter((x) => { const k = `${x.kind}|${x.value}`; if (seen.has(k)) return false; seen.add(k); return true; });
  }

  /**
   * Closes a call from this side (no audio, session timer expired, maximum call length) and tells its source with a
   * BYE, so the source stops sending audio to ports this logger is about to give to other calls and knows the
   * recording has ended (an SBC can then start a new recording session for a call that is still up).
   * Not while a router is moving the call to another logger: the source's dialog now belongs to that logger, and a
   * BYE from here would end the recording there too.
   */
  hangup(s, reason) {
    const moving = s.handover && Date.now() - s.handover.at < HANDOVER_HOLD_MS;
    for (const d of (moving ? [] : s.legs ? [...s.legs.values()].filter((l) => !l.ended) : [s])) {
      try { this.sendBye(d, reason); } catch (err) { this.log.warn({ session: s.key, err: err.message }, 'could not send BYE to the source'); }
    }
    if (moving) this.log.warn({ session: s.key, callId: s.callId }, 'call closed here while being moved to another logger — the source is not sent a BYE');
    this.finish(s, reason);
  }

  /**
   * INFO with X-Rec-Handover from a router (planned maintenance: calls are moved off this logger before it stops).
   *   prepare  → 200 with what the router needs to move the call (JSON): the INVITE to forward to the next logger
   *              (handoverInvite), the dialog (tags, the source's Contact and transport, CSeq) and the SDP origin.
   *              The call is marked as being moved, so this logger does not BYE the source meanwhile.
   *              409 when another router is already moving it, or it cannot be moved (Cisco Built-in-Bridge).
   *   cancel   → the move did not happen: the call carries on here as before.
   */
  handover(s, msg, ctx, fromOk, reply) {
    if (!fromOk) { reply(403, 'Forbidden'); return; }
    if (!s || s.finished) { reply(481, 'Call/Transaction Does Not Exist'); return; }
    const what = String(sip.header(msg, 'x-rec-handover')).split(';')[0].trim().toLowerCase();
    const by = (/;\s*by=([^;\s]+)/i.exec(sip.header(msg, 'x-rec-handover')) || [])[1] || ctx.remote;
    if (what === 'cancel') {
      if (s.handover && s.handover.by === by) s.handover = null;
      reply(200, 'OK');
      this.log.info({ session: s.key, callId: s.callId, by }, 'move to another logger called off — the call carries on here');
      return;
    }
    if (what !== 'prepare') { reply(400, 'Bad Request'); return; }
    if (s.group || s.cisco) { reply(409, 'Conflict', { extra: [['Warning', '399 recorder "Cisco Built-in-Bridge calls are not moved"']] }); return; }
    if (!s.inviteText || !s.answered) { reply(409, 'Conflict', { extra: [['Warning', '399 recorder "call not ready to move"']] }); return; }
    if (s.handover && s.handover.by !== by && Date.now() - s.handover.at < HANDOVER_HOLD_MS) { reply(409, 'Conflict', { extra: [['Warning', '399 recorder "already being moved"']] }); return; }
    s.handover = { at: Date.now(), by };
    const inv = sip.parseMessage(s.inviteText);
    const body = JSON.stringify({
      callId: s.callId, key: s.key, invite: handoverInvite(s),
      from: sip.header(inv, 'from'), to: s.dlg.local, toTag: s.toTag, contact: s.dlg.target, cseq: (sip.cseqOf(inv) || {}).seq || 1,
      localCseq: s.dlg.cseq || 0, // the last CSeq used by the recorder side of the dialog

      sourceTransport: s.dlg.sourceTransport || null, sourceIntegrationId: s.meta.sourceIntegrationId || null,
      origin: { sess: String(s.sessionId), ver: s.version || 0 },
    });
    reply(200, 'OK', { extra: [['Content-Type', 'application/json']], body });
    this.log.info({ session: s.key, callId: s.callId, by }, 'router is moving this call to another logger (planned) — recording continues here until the move is done');
  }

  /**
   * BYE with X-Rec-Moved from the router: the source now sends this call to another logger. This part of the call
   * is finished (ending where its audio stopped) and the source is not told: its recording carries on there.
   */
  released(s, msg) {
    const to = sip.header(msg, 'x-rec-moved');
    const last = Math.max(0, ...s.streams.filter((x) => !x.rejected).map((x) => x.lastRx || 0));
    if (last) s.lastEnd = Math.min(Date.now(), last + 20);
    s.meta.movedTo = { logger: Number(to) || to, at: new Date().toISOString() };
    this.log.info({ session: s.key, callId: s.callId, to }, 'call moved to another logger — this part of it is finished');
    this.finish(s, 'moved');
  }

  /**
   * Sends a BYE within a call's dialog, best effort (its answer is not waited for): on the source's own connection
   * when the INVITE came on one, otherwise to the source's Contact over UDP or a new TCP connection. A source
   * reached only over TLS through a router is not told (this logger holds no CA to check it against).
   * `byeOnClose: false` in the logger's config turns this off.
   * @returns {boolean} whether a BYE was sent
   */
  sendBye(s, reason) {
    const d = s.dlg;
    if (this.cfg.byeOnClose === false || !d || !d.target || !s.answered) return false;
    const next = d.routes.length ? sip.uriOf(d.routes[0]) : d.target; // loose routing: the first route, else the Contact
    const m = /^(sips?):(?:[^@]+@)?(\[[^\]]+\]|[^;:>]+)(?::(\d+))?/i.exec(next || '');
    if (!m) return false;
    const own = d.direct && d.ctx && d.ctx.sock && !d.ctx.sock.destroyed;
    const want = own ? d.ctx.transport : (/^sips$/i.test(m[1]) ? 'tls' : ((/;transport=(\w+)/i.exec(next) || [])[1] || d.sourceTransport || 'udp').toLowerCase());
    if (!own && (want === 'tls' || (want === 'udp' && !this.udp))) {
      this.log.warn({ session: s.key, callId: d.callId, transport: want }, 'the source cannot be sent a BYE from here — it is not told the recording was closed');
      return false;
    }
    const udp = want === 'udp';
    const via = `SIP/2.0/${want.toUpperCase()} ${this.cfg.advertiseIp}:${want === 'tls' ? this.cfg.tlsPort : this.cfg.sipPort};branch=${sip.newBranch()}${udp ? ';rport' : ''}`;
    const text = sip.build(`BYE ${d.target} SIP/2.0`, [
      ['Via', via], ['Max-Forwards', '70'], ...d.routes.map((r) => ['Route', r]),
      ['From', d.local], ['To', d.remote], ['Call-ID', d.callId], ['CSeq', `${++d.cseq} BYE`],
      ['Reason', `SIP;cause=408;text="recording closed: ${String(reason).replace(/["\r\n]/g, '')}"`],
    ]);
    const host = m[2].replace(/^\[|\]$/g, '');
    const port = Number(m[3]) || 5060;
    if (own) d.ctx.send(text);
    else if (udp) {
      // no transaction is kept for it: sent three times, as a retransmitting client would
      for (const wait of [0, 500, 1500]) setTimeout(() => { try { this.udp.send(Buffer.from(text), port, host); } catch { /* socket closed */ } }, wait).unref();
    } else {
      const sock = net.connect({ host, port });
      sock.setNoDelay(true);
      sock.on('error', () => {});
      sock.on('data', () => sock.destroy()); // the answer: nothing more to say
      sock.setTimeout(5000, () => sock.destroy());
      sock.write(text);
    }
    this.log.info({ session: s.key, callId: d.callId, reason }, 'BYE sent to the source — the recording was closed from this side');
    return true;
  }

  /** In-dialog requests must carry the tags we established; otherwise they are some other call's (or a spoof). */
  sameDialog(s, msg) {
    const from = sip.tagOf(sip.header(msg, 'from')) || '';
    const to = sip.tagOf(sip.header(msg, 'to')) || '';
    if (s.fromTag && from !== s.fromTag) return false;
    if (to && s.toTag && to !== s.toTag) return false;
    return true;
  }

  /** Honour SIP session timers as the UAS: if the SBC stops refreshing, the session is closed locally (no BYE sent). */
  refreshTimer(s, msg) {
    const se = parseInt(sip.header(msg, 'session-expires') || '', 10);
    clearTimeout(s.expiry);
    if (se > 0) s.expiry = setTimeout(() => this.hangup(s, 'session-timer expired (SBC stopped refreshing)'), se * 1000 + 32000);
  }

  /** Closes every stream at the same moment and hands the folder to the uploader. */
  /** Drops a takeover session the router could not complete (nothing was recorded on it). */
  discard(s) {
    const g = s.group || s;
    const legs = g.legs ? [...g.legs.values()] : [s];
    for (const l of legs) { this.sessions.delete(l.callId); clearTimeout(l.expiry); clearTimeout(l.pendingOk); }
    if (g.legs) this.groups.forEach((v, k) => { if (v === g) this.groups.delete(k); });
    g.finished = true;
    this.abandon(g.streams || [], g.dir);
    this.log.warn({ session: g.key, callId: s.callId }, 'takeover discarded by the router (the source did not accept the move)');
  }

  /** Tracks time on hold (sent with the recording, so call quality doesn't count a hold as missing audio). */
  setHeld(s, held) {
    const now = Date.now();
    if (held && !s.held) s.heldSince = now;
    if (!held && s.held) {
      if (s.heldSince) s.heldMs = (s.heldMs || 0) + (now - s.heldSince);
      s.heldSince = null;
      for (const st of (s.streams || [])) if (st.writer) st.writer.holdEnded();
    }
    s.held = held;
  }

  /** Total hold time of a session, or the longest of a Cisco call's legs, up to `end`. */
  heldTotal(s, end) {
    const one = (x) => (x.heldMs || 0) + (x.held && x.heldSince ? Math.max(0, end - x.heldSince) : 0);
    return s.legs ? Math.max(0, ...[...s.legs.values()].map(one)) : one(s);
  }

  finish(s, reason) {
    if (s.group) { this.endLeg(s, reason); return; } // a Cisco leg: the session finishes when all legs have ended
    if (s.finished) return;
    if (s.legs) {
      for (const l of s.legs.values()) { l.ended = true; this.sessions.delete(l.callId); clearTimeout(l.expiry); clearTimeout(l.pendingOk); }
      clearTimeout(s.finishTimer);
      this.groups.forEach((v, k) => { if (v === s) this.groups.delete(k); });
    }
    s.finished = true;
    this.sessions.delete(s.callId);
    clearTimeout(s.expiry);
    clearTimeout(s.pendingOk);
    const end = s.lastEnd || Date.now(); // Cisco: when the last leg ended, not when the grace timer fired
    // closed here and not by the source (no audio, session timer, maximum length): the source may still be sending
    const rest = endedBySource(reason) && !s.unclean ? 0 : (this.cfg.portRestMs === undefined ? PORT_REST_MS : this.cfg.portRestMs);
    const closed = [];
    for (const st of s.streams.filter((x) => !x.rejected && x.writer)) { // a stream still being set up has no writer yet
      try {
        st.writer.close(end);
        closed.push(st);
      } catch (err) {
        // the other streams must still close and release their ports; the session is listed without this one
        this.log.error({ session: s.key, stream: st.label, err: err.message }, 'closing a recorded stream failed');
      } finally {
        try { st.sock.close(); } catch { /* closed */ }
        this.ports.give(st.port, rest);
      }
    }
    // hashing (and, for G.722 / G.729 / Opus, decoding) happen without holding up other calls; then session.json
    // hands the session to the uploader. Metadata that came with the BYE (stop times) is folded in first.
    this.writeSession(s, { meta: s.meta, dir: s.dir, entries: closed.map((st) => ({ st, w: st.writer })), end, reason, heldMs: () => this.heldTotal(s, end), wait: s.metaPending })
      .catch((err) => this.log.error({ session: s.key, err: err.message }, 'finishing the recording failed'));
    this.log.info({ session: s.key, reason, durationSec: Math.round((end - s.start) / 1000),
      streams: closed.map((st) => {
        const x = st.writer.result && st.writer.result.stats || {};
        return `${st.label}: rx ${x.received || 0}, lost ${x.lost || 0}, ooo ${x.reordered || 0}${x.foreign ? `, rejected from other sources ${x.foreign}` : ''}`;
      }) }, 'recording finished — queued for upload');
  }

  /**
   * Finishes a recording's files (hash, decode) and writes its session.json, which hands it to the uploader: when a
   * call ends, and for each part of a long call split into recordings of a set length (split).
   * @param {object} s  the session (its parties and vendor identities)
   * @param {{meta:object, dir:string, entries:Array<{st:object, w:StreamWriter}>, end:number, reason:string, heldMs:()=>number, wait?:Promise}} o
   */
  async writeSession(s, o) {
    await Promise.all([...o.entries.map((e) => e.w.finalize(this.cfg.ffmpegPath)), o.wait].filter(Boolean));
    // the encoded audio as it arrived (G.722 / G.729 / Opus), archived beside the decoded WAVs; listed after them
    const originals = o.entries.flatMap(({ st, w }) => ((w.result || {}).originals || []).map((x) => ({
      label: x.label, role: st.role, kind: 'original', file: x.file, sha256: x.sha256, bytes: x.bytes, name: x.file,
    })));
    const streams = o.entries.flatMap(({ st, w }) => {
      const r = w.result || {};
      const segs = (r.parts && r.parts.length) ? r.parts : [r];
      const codec = (r.stats && r.stats.codec) || (codecs.CODECS[st.codecName] || codecs.BY_PT[st.payload] || {}).name || null;
      return segs.map((seg, i) => ({
        label: st.label, role: st.role, file: path.basename(seg.file || st.file), sha256: seg.sha256,
        bytes: seg.bytes, durationMs: seg.durationMs, aor: st.aor, name: st.name,
        // packet stats belong to the stream as a whole: only the first hour-file carries them (call quality)
        stats: i === 0 ? r.stats : undefined,
        codec, rtpSource: w.source || null,
      }));
    });
    const local = streams.find((x) => x.role === 'local');
    const remote = streams.find((x) => x.role === 'remote');
    const m = o.meta;
    await writeJsonAtomicAsync(path.join(o.dir, 'session.json'), {
      ...m,
      endTime: new Date(o.end).toISOString(),
      endReason: o.reason,
      heldMs: o.heldMs(),
      localParty: s.cisco ? (m.cisco.nearAddr || null) : (local && (local.name || local.aor)) || null,
      remoteParty: s.cisco ? (m.cisco.farAddr || null) : (remote && (remote.name || remote.aor)) || null,
      identities: s.cisco ? ciscoIdentities(m.cisco) : this.identitiesOf({ ...s, meta: m }, streams),
      streams: [...streams, ...originals],
    });
  }

  /** After a crash: folders with meta.json but no session.json are closed as "recovered" so their audio still reaches the archive. */
  async recoverInterrupted() {
    for (const d of fs.readdirSync(this.cfg.spoolDir, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const dir = path.join(this.cfg.spoolDir, d.name);
      if (fs.existsSync(path.join(dir, 'session.json'))) continue;
      if (!fs.existsSync(path.join(dir, 'meta.json'))) {
        // a call whose setup never finished: remove it if it holds no audio at all
        let names = [];
        try { names = fs.readdirSync(dir); } catch { continue; }
        const empty = names.every((f) => /^stream-.*\.(wav|raw|idx|codec|ogg|pcm)$/.test(f) && fs.statSync(path.join(dir, f)).size <= 44);
        if (empty) { fs.rmSync(dir, { recursive: true, force: true }); this.removedEmpty = (this.removedEmpty || 0) + 1; }
        continue;
      }
      try {
        await this.recoverFolder(d.name, dir);
      } catch (err) {
        // leave the folder as it is for an operator: one damaged folder must not stop the recorder from starting
        this.log.error({ session: d.name, err: err.message }, 'could not recover a recording interrupted by a restart');
      }
    }
    if (this.removedEmpty) this.log.warn({ folders: this.removedEmpty }, 'removed empty folders left by calls whose setup failed');
  }

  /** Closes one interrupted session folder: fixes each WAV header, decodes left-over frames, writes session.json. */
  async recoverFolder(name, dir) {
    const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
    const files = fs.readdirSync(dir).filter((f) => /^stream-.*\.wav$/.test(f)).sort((a, b) => {
      const pa = /^stream-(.+?)(?:\.(\d{3}))?\.wav$/.exec(a);
      const pb = /^stream-(.+?)(?:\.(\d{3}))?\.wav$/.exec(b);
      if (!pa || !pb) return a.localeCompare(b);
      return pa[1].localeCompare(pb[1]) || (Number(pa[2] || 1) - Number(pb[2] || 1));
    });
    const startMs = new Date(meta.startTime).getTime();
    let lastWrite = startMs;
    const streams = [];
    let firstLabel = null;
    for (const f of files) {
      const p = path.join(dir, f);
      const size = fs.statSync(p).size;
      let dataBytes = Math.max(0, size - 44);
      dataBytes -= dataBytes % 2; // not `& ~1`: bitwise ops truncate to 32 bits and would zero a > 2 GiB file
      // the codec named beside the WAV decides the rate (the header may predate the first packet)
      const named = fs.existsSync(`${p}.codec`) ? codecs.CODECS[fs.readFileSync(`${p}.codec`, 'utf8').trim()] : null;
      let rate;
      const fd = fs.openSync(p, 'r+');
      try {
        const head = Buffer.alloc(28);
        fs.readSync(fd, head, 0, 28, 0);
        rate = named ? named.rate : [8000, 16000].includes(head.readUInt32LE(24)) ? head.readUInt32LE(24) : 8000;
        fs.writeSync(fd, wavHeader(dataBytes, rate), 0, 44, 0); // header may be up to 10 s stale
        fs.ftruncateSync(fd, 44 + dataBytes);
      } finally {
        fs.closeSync(fd);
      }
      lastWrite = Math.max(lastWrite, fs.statSync(p).mtimeMs);
      // G.722 / G.729 / Opus frames still beside the WAV: decode them into it (<wav>.codec names the codec)
      if (fs.existsSync(`${p}.raw`)) {
        await codecs.decodeInto(p, rate === 16000 ? 'g722' : 'g729', this.cfg.ffmpegPath)
          .catch((err) => this.log.error({ session: name, err: err.message }, 'could not decode a recovered stream'));
      }
      const parsed = /^stream-(.+?)(?:\.(\d{3}))?\.wav$/.exec(f);
      // every hour-file of a stream is that stream: its label and side come from the call's own list (meta.json),
      // or, for folders written before that list existed, from the file name (the first stream is the local side)
      const known = (meta.streamFiles || {})[parsed ? `stream-${parsed[1]}.wav` : f];
      const label = known ? String(known.label) : parsed ? parsed[1] : f.replace(/^stream-|\.wav$/g, '');
      if (firstLabel === null) firstLabel = label;
      const m = ((meta.siprec && meta.siprec.streams) || []).find((x) => x.label === label) || {};
      streams.push({
        label, role: meta.cisco ? (label === '1' ? 'local' : 'remote') : known ? known.role : (label === firstLabel ? 'local' : 'remote'), file: f, sha256: hashFile(p),
        bytes: 44 + dataBytes, durationMs: Math.round((dataBytes / 2 / rate) * 1000), aor: m.aor || null, name: m.name || null, stats: { recovered: true },
      });
    }
    const audioStreams = streams.length;
    // the encoded audio kept beside the WAVs (now, or before the restart) goes to the archive with them
    for (const f of fs.readdirSync(dir).filter((x) => codecs.ORIGINAL_RE.test(x)).sort()) {
      const p = path.join(dir, f);
      streams.push({ label: codecs.originalLabel(f), role: 'mixed', kind: 'original', file: f, sha256: hashFile(p), bytes: fs.statSync(p).size, name: f });
    }
    // the file time is not the end of the call (the WAV header is rewritten every few seconds while a call is open),
    // so the call ends where its longest stream's audio ends; the file time only caps it
    const audioEnd = startMs + Math.max(0, ...streams.slice(0, audioStreams).map((x) => x.durationMs));
    const endMs = Math.min(lastWrite, audioEnd > startMs ? audioEnd : lastWrite);
    const session = { ...meta, endTime: new Date(endMs).toISOString(), endReason: 'recovered after recorder restart', streams,
      identities: meta.cisco ? ciscoIdentities(meta.cisco) : [...ext.identities(meta.siprec && meta.siprec.ext), ...streams.flatMap((x) => identitiesFromAor(x.aor))],
      localParty: meta.cisco ? meta.cisco.nearAddr : undefined, remoteParty: meta.cisco ? meta.cisco.farAddr : undefined };
    writeJsonAtomic(path.join(dir, 'session.json'), session);
    this.log.warn({ session: name, streams: audioStreams, seconds: Math.round((endMs - startMs) / 1000) }, 'recovered a recording interrupted by a restart');
  }

  /** Graceful stop: close every active recording so nothing is lost. */
  async stop() {
    const open = new Set([...this.sessions.values()].map((v) => v.group || v));
    for (const s of open) this.finish(s.legs ? s : s, 'recorder shutting down');
    for (const g of this.groups.values()) if (!g.finished) this.finish(g, 'recorder shutting down');
    clearInterval(this.watchdogTimer);
    clearInterval(this.splitTimer);
    if (this.udp) this.udp.close();
    // open SIP connections (e.g. routers') would keep the server from closing: the calls are finished, so drop them
    for (const s of this.tcpConns) s.destroy();
    if (this.tcp) await new Promise((r) => this.tcp.close(() => r()));
    if (this.tls) await new Promise((r) => this.tls.close(() => r()));
  }
}

module.exports = { Srs, PortPool, allowed, identitiesFromAor, parseCiscoLeg, ciscoIdentities, mediaAddr };
