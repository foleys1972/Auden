'use strict';
/**
 * Recording Router (spec Part 9.1).
 *
 * The only SIP destination SBCs and CUCM are configured with. For each NEW recording session it
 * picks a logger from the controller's placement view and proxies the INVITE to it. It adds no
 * Record-Route, so everything after setup (ACK for 2xx, re-INVITE, BYE) goes straight to the
 * logger's Contact: the router holds no call state and can be restarted or drained at any time.
 * If a source sends an in-dialog request here anyway, the logger is found from the dialog's To-tag
 * (loggers issue tags of the form L<logger id>-…), so this works after a restart or on the other router.
 *
 *  - OPTIONS keepalives: 200 while it can place calls, 503 when draining or when no logger is available.
 *    A PBX, SBC or CUCM node is never refused for maintenance: that is done on the source system.
 *  - Source → group: by the source address (PBX / SBC / CUCM node IPs from the group's integrations).
 *  - Affinity: both legs of a Cisco BiB call go to the same logger. The logger is chosen from the legs' shared
 *    key by hashing (highest score among loggers with room), so every router picks the same one even when
 *    CUCM sends the two legs through different routers.
 *  - Least-loaded logger otherwise, within each logger's call limit. The limit comes from the console:
 *    the pool's calls-per-logger setting, the logger's own limit and its port range, whichever is lowest.
 *    A logger's load is its latest call count plus the calls this router placed on it since that count. The
 *    count comes straight from the logger (X-Rec-Load on its keepalive answers every 2 s, its call answers and
 *    refusals) when that is newer than its last heartbeat to the console: heartbeats lag under load, and calls
 *    that have ended would otherwise still count, making loggers look full when they are not.
 *  - If a logger can't be reached or answers 503 (full), the INVITE is placed on the next logger that
 *    hasn't been tried, and the full logger is skipped for a few seconds.
 *  - SIP over TLS: sources can reach the router on tlsPort (cfg.tlsCert / tlsKey), and the router can reach
 *    loggers over TLS on loggerTlsPort (verified against tlsCa when given). A logger tells a TLS source to send
 *    its in-dialog requests to the logger's own TLS address.
 */
const fs = require('fs');
const net = require('net');
const tls = require('tls');
const dgram = require('dgram');
const crypto = require('crypto');
const sip = require('../../common/sip');
const { Failover } = require('./failover');
const { VrcProxy } = require('./vrc-proxy');
const { allowed } = require('../../common/addresses');
const { parseCiscoLeg, pairKey } = require('../../common/cisco');

const AFFINITY_TTL = 4 * 3600 * 1000;
const DIRECT_FRESH_MS = 6000; // a logger that answered this recently is reachable (keepalives every 2 s)
const TXN_TTL = 64000;
const PLACEMENT_TTL = 60000; // placements older than this are always covered by a heartbeat
const BUSY_SKIP_MS = 2000;   // a logger that answered 503 gets no new calls for this long

class Router {
  /**
   * @param {object} o
   * @param {{sipIp:string, sipPort:number, advertiseIp:string, cacheFile:string}} o.cfg
   * @param {import('./console-client').ConsoleClient} o.client
   * @param {import('pino').Logger} o.log
   */
  constructor({ cfg, client, log }) {
    Object.assign(this, { cfg, client, log });
    this.mode = 'active';
    this.view = null;
    this.txns = new Map();      // our branch -> transaction
    this.byOrigBranch = new Map(); // source's branch -> our branch (for CANCEL / non-2xx ACK)
    this.dialogs = new Map();   // Call-ID -> { loggerId, address, at }
    this.affinity = new Map();  // cisco group key -> { loggerId, at }
    this.placements = new Map(); // logger id -> times (ms) this router placed a call there, kept for PLACEMENT_TTL
    this.busyUntil = new Map();  // logger id -> time until which it is skipped after answering 503
    this.viewAt = 0;             // when the current placement view was received
    this.loggerConns = new Map();
    this.heard = new Map();      // logger id -> when anything last arrived from it (responses, late probe answers)
    this.direct = new Map();     // logger id -> { load, limit, at }: its own count, from X-Rec-Load
    this.stats = { placed: 0, refused: 0, noLogger: 0 };
    this.failover = new Failover(this); // moves calls off a failed logger (lib/failover.js)
    // IPTrade turrets open their control session here; it is forwarded to a logger in this router's site
    this.vrc = new VrcProxy({ listenIp: cfg.sipIp, advertiseIp: cfg.advertiseIp, sipPort: cfg.sipPort, log });
    if (fs.existsSync(cfg.cacheFile)) {
      try { this.view = JSON.parse(fs.readFileSync(cfg.cacheFile, 'utf8')); } catch { /* ignore */ }
    }
  }

  async start() {
    this.udp = dgram.createSocket('udp4');
    this.udp.on('message', (b, rinfo) => this.onText(b.toString('utf8'), {
      transport: 'udp', remote: rinfo.address, send: (t) => this.udp.send(Buffer.from(t), rinfo.port, rinfo.address),
    }));
    await new Promise((res, rej) => { this.udp.once('error', rej); this.udp.bind(this.cfg.sipPort, this.cfg.sipIp, res); });
    this.tcp = net.createServer((sock) => {
      sock.setNoDelay(true);
      const remote = (sock.remoteAddress || '').replace(/^::ffff:/, '');
      const framer = new sip.StreamFramer((t) => this.onText(t, { transport: 'tcp', remote, sock, send: (r) => { if (!sock.destroyed) sock.write(r); } }));
      sock.on('data', (c) => framer.push(c));
      sock.on('error', () => {});
    });
    await new Promise((res, rej) => { this.tcp.once('error', rej); this.tcp.listen(this.cfg.sipPort, this.cfg.sipIp, res); });
    this.listening = `udp+tcp:${this.cfg.sipIp}:${this.cfg.sipPort}`;
    if (this.cfg.tlsPort) {
      if (!this.cfg.tlsCert || !this.cfg.tlsKey) throw new Error('SIP over TLS needs a certificate and key (tlsCert, tlsKey: PEM files)');
      this.tls = tls.createServer({ cert: fs.readFileSync(this.cfg.tlsCert), key: fs.readFileSync(this.cfg.tlsKey), minVersion: 'TLSv1.2' }, (sock) => {
        sock.setNoDelay(true);
        const remote = (sock.remoteAddress || '').replace(/^::ffff:/, '');
        const framer = new sip.StreamFramer((t) => this.onText(t, { transport: 'tls', remote, sock, send: (r) => { if (!sock.destroyed) sock.write(r); } }));
        sock.on('data', (c) => framer.push(c));
        sock.on('error', () => {});
      });
      this.tls.on('tlsClientError', (err, sock) => this.log.warn({ from: sock && (sock.remoteAddress || '').replace(/^::ffff:/, ''), err: err.message }, 'TLS handshake failed'));
      await new Promise((res, rej) => { this.tls.once('error', rej); this.tls.listen(this.cfg.tlsPort, this.cfg.sipIp, res); });
      this.listening += ` tls:${this.cfg.sipIp}:${this.cfg.tlsPort}`;
    }
    if (this.cfg.loggerTlsPort) {
      this.loggerTlsOpts = { minVersion: 'TLSv1.2', ...(this.cfg.tlsCa ? { ca: fs.readFileSync(this.cfg.tlsCa) } : { rejectUnauthorized: false }) };
      if (!this.cfg.tlsCa) this.log.warn('SIP over TLS to loggers without tlsCa: the connection is encrypted but the loggers\' certificates are not checked');
    }
    this.sipListening = this.listening;
    await this.refreshView();
    this.viewTimer = setInterval(() => this.refreshView(), 3000);
    this.gcTimer = setInterval(() => this.gc(), 30000);
    this.failover.start();
    this.log.info(`Recording Router listening on ${this.listening}`);
  }

  async refreshView() {
    if (this.viewRefresh) return this.viewRefresh;
    this.viewRefresh = this.fetchView();
    try { await this.viewRefresh; } finally { this.viewRefresh = null; }
  }

  async fetchView() {
    try {
      const v = await this.client.placement();
      if (this.stopped) return;
      this.view = v;
      this.viewAt = Date.now();
      fs.writeFileSync(this.cfg.cacheFile, JSON.stringify(v));
      await this.vrc.setView(v);
      this.listening = [this.sipListening, this.vrc.listening].filter(Boolean).join(' ');
      // loggers put into maintenance with "move calls": their calls are moved to other loggers (planned, no loss)
      for (const g of v.groups || []) for (const m of g.members || []) if (m.evacuate) this.failover.evacuate(m);
    } catch (err) {
      if (!this.view) this.log.error({ err: err.message }, 'no placement view yet and console unreachable — refusing calls');
      else this.log.warn({ err: err.message }, 'console unreachable — placing calls with the cached placement view');
    }
  }

  gc() {
    const now = Date.now();
    for (const [k, t] of this.txns) if (now - t.at > TXN_TTL) { this.txns.delete(k); this.byOrigBranch.delete(t.origBranch); }
    for (const [k, d] of this.dialogs) if (now - d.at > 24 * 3600 * 1000) this.dialogs.delete(k);
    for (const [k, a] of this.affinity) if (now - a.at > AFFINITY_TTL) this.affinity.delete(k);
    for (const [k, list] of this.placements) { const keep = list.filter((t) => now - t < PLACEMENT_TTL); if (keep.length) this.placements.set(k, keep); else this.placements.delete(k); }
    for (const [k, t] of this.busyUntil) if (t < now) this.busyUntil.delete(k);
  }

  canPlace() {
    return this.mode === 'active' && this.view && this.view.groups.some((g) => g.loggers.some((l) => this.usable(l)));
  }

  onText(text, ctx) {
    let msg;
    try { msg = sip.parseMessage(text); } catch { return; }
    if (!msg.isRequest) { this.failover.onSourceResponse(msg); return; } // a source answering our re-INVITE after a failover
    const reply = (status, reason, extra = []) => ctx.send(sip.buildResponse(msg, status, reason, { extra }));
    const toTag = sip.tagOf(sip.header(msg, 'to'));
    try {
      if (msg.method === 'OPTIONS' && !toTag) {
        if (!this.canPlace()) reply(503, 'Service Unavailable', [['Retry-After', '30']]);
        else reply(200, 'OK', [['Allow', 'INVITE, ACK, BYE, CANCEL, OPTIONS, UPDATE']]);
        return;
      }
      if (msg.method === 'INVITE' && !toTag) { this.placeInvite(text, msg, ctx, reply); return; }
      if (msg.method === 'CANCEL') { this.cancel(text, msg, ctx, reply); return; }
      // anything else should go to the logger's Contact directly; relay it if a source sends it here anyway
      const d = this.dialogs.get(sip.header(msg, 'call-id')) || this.dialogFromTag(toTag);
      const ourBranch = this.byOrigBranch.get(sip.branchOf(sip.headers(msg, 'via')[0]));
      if (msg.method === 'ACK' && ourBranch) {
        // ACK for a non-2xx final response. If the transaction is gone, the response came from this router
        // (e.g. 503 after every logger refused) or has expired, and there is nothing to pass on.
        const t = this.txns.get(ourBranch);
        if (t) this.forward(text, t.logger, t.ourVia, null);
        return;
      }
      if (d) { this.relay(text, msg, ctx, d); return; }
      if (msg.method !== 'ACK') reply(481, 'Call/Transaction Does Not Exist');
    } catch (err) {
      this.log.error({ err: err.message, method: msg.method }, 'router error');
      if (msg.method !== 'ACK') reply(500, 'Server Error');
    }
  }

  /** The logger that owns a dialog, from the To-tag it issued (L<id>-…). Needs no state, so it survives restarts. */
  dialogFromTag(toTag) {
    const m = /^L(\d+)-/.exec(toTag || '');
    if (!m || !this.view) return null;
    const id = Number(m[1]);
    for (const g of this.view.groups) {
      const l = (g.members || []).find((x) => Number(x.id) === id) || g.loggers.find((x) => Number(x.id) === id);
      if (l) return { loggerId: l.id, logger: l, at: Date.now() };
    }
    return null;
  }

  /** Which group a source belongs to, from its address. */
  sourceOf(ip) {
    const hits = (this.view ? this.view.sources : []).filter((s) => allowed(ip, [s.match]));
    return hits.find((s) => !s.maintenance) || hits[0] || null;
  }

  choose(group, msg, exclude = new Set()) {
    const cisco = parseCiscoLeg(sip.header(msg, 'from'));
    const key = cisco ? `${group.id}:${pairKey(cisco)}` : null;
    if (key && this.affinity.has(key)) {
      const a = this.affinity.get(key);
      const m = group.members.find((x) => x.id === a.loggerId);
      if (m && !exclude.has(m.id) && this.usable(m)) return { logger: m, key, affinity: true };
    }
    const now = Date.now();
    const cand = group.loggers.filter((l) => !exclude.has(l.id) && this.usable(l) && !((this.busyUntil.get(l.id) || 0) > now) && this.load(l) < this.limit(l))
      .sort((a, b) => this.load(a) / this.limit(a) - this.load(b) / this.limit(b) || this.load(a) - this.load(b));
    if (key && cand.length > 1) {
      // Cisco leg: rendezvous hashing, so the other leg lands on the same logger whichever router it reaches
      const score = (l) => crypto.createHash('sha1').update(`${key}|${l.id}`).digest().readUInt32BE(0);
      cand.sort((a, b) => score(b) - score(a));
    }
    return cand.length ? { logger: cand[0], key, affinity: false } : null;
  }

  /**
   * A logger's load as this router sees it: the calls it last reported, plus the calls this router placed
   * on it after that report was made (the report's age comes with the placement view).
   */
  load(l) {
    const reportedAt = this.viewAt - (Number(l.statusAgeMs) || 0);
    const d = this.direct.get(l.id);
    const fromLogger = d && d.at >= reportedAt;
    if (fromLogger && d.seen !== null) {
      // exact: the logger's count has every call that reached it; ours still on the way are those we sent on this
      // connection that it had not seen when it answered
      const c = this.loggerConns.get(l.id);
      const sent = c && c.sock === d.sock ? (d.sock.sentInvites || 0) : 0;
      return d.load + Math.max(0, sent - d.seen) + (c && c.sock !== d.sock ? (c.sock.sentInvites || 0) : 0);
    }
    // otherwise: the count plus our calls placed after it (a console report is older and coarser: a small margin)
    const since = fromLogger ? d.at : reportedAt - 250;
    const mine = (this.placements.get(l.id) || []).filter((t) => t > since).length;
    return (fromLogger ? d.load : (Number(l.activeCalls) || 0)) + mine;
  }

/**
   * Can a logger be given calls: it answered this router in the last few seconds (its own word beats the console's),
   * or, failing that, the console heard from it recently.
   */
  usable(l) {
    const d = this.direct.get(l.id);
    if (d && Date.now() - d.at < DIRECT_FRESH_MS) return true;
    return l.online !== false;
  }

  /** A logger's call limit: the console's (pool, logger, ports), and never above what the logger itself says. */
  limit(l) {
    const d = this.direct.get(l.id);
    return d && d.limit > 0 ? Math.min(l.maxSessions, d.limit) : l.maxSessions;
  }

  /** X-Rec-Load: "calls/limit" from a logger's reply. */
  noteLoad(loggerId, msg, sock) {
    const h = sip.header(msg, 'x-rec-load') || '';
    const m = /^\s*(\d+)\s*\/\s*(\d+)/.exec(h);
    const seen = /;\s*seen=(\d+)/.exec(h);
    if (m) this.direct.set(loggerId, { load: Number(m[1]), limit: Number(m[2]), at: Date.now(), seen: seen ? Number(seen[1]) : null, sock });
  }

  /** A logger in the placement view, by id. */
  loggerById(id) {
    for (const g of (this.view ? this.view.groups : [])) {
      const l = g.loggers.find((x) => x.id === id) || (g.members || []).find((x) => x.id === id);
      if (l) return l;
    }
    return null;
  }

  continuingCisco(msg, remote, tried) {
    const leg = parseCiscoLeg(sip.header(msg, 'from'));
    if (!leg) return null;
    for (const c of this.failover.calls.values()) {
      if (!c.src || !c.ctx || c.ctx.remote !== remote || c.ciscoKey !== `${c.src.groupId}:${pairKey(leg)}` ||
          tried.has(c.loggerId)) continue;
      const group = this.view.groups.find((g) => g.id === c.src.groupId);
      const logger = group && (group.members || []).find((m) => m.id === c.loggerId);
      if (logger && this.usable(logger)) return { src: c.src, group, logger };
    }
    return null;
  }

  placeInvite(text, msg, ctx, reply, tried = new Set()) {
    const callId = sip.header(msg, 'call-id');
    if (this.mode !== 'active') { this.stats.refused++; reply(503, 'Service Unavailable', [['Retry-After', '30']]); return; }
    let src = this.sourceOf(ctx.remote);
    const continuing = !src && this.continuingCisco(msg, ctx.remote, tried);
    if (continuing) src = continuing.src;
    if (!src) {
      this.stats.refused++;
      this.log.warn({ from: ctx.remote, callId }, 'INVITE from an address that is not a source this router takes calls from (not in a recording group, or its integration is allocated to other routers) — refused');
      reply(403, 'Forbidden');
      return;
    }
    const group = continuing ? continuing.group : this.view.groups.find((g) => g.id === src.groupId);
    const pick = continuing ? { logger: continuing.logger, affinity: true } : group && this.choose(group, msg, tried);
    if (!pick) {
      this.stats.noLogger++;
      // logged at most once per 10 s with a count, so an overload doesn't flood the log
      this.noLoggerCount = (this.noLoggerCount || 0) + 1;
      if (!this.noLoggerAt || Date.now() - this.noLoggerAt > 10000) {
        this.log.error({ group: group && group.name, callId, refusedSinceLast: this.noLoggerCount, tried: tried.size }, 'NO LOGGER AVAILABLE in the recording group — call not recorded');
        this.noLoggerAt = Date.now();
        this.noLoggerCount = 0;
      }
      reply(503, 'Service Unavailable', [['Retry-After', '10']]);
      return;
    }
    if (!tried.size) reply(100, 'Trying');
    if (pick.key) this.affinity.set(pick.key, { loggerId: pick.logger.id, at: Date.now() });
    const origBranch = sip.branchOf(sip.headers(msg, 'via')[0]);
    const branch = `z9hG4bK${crypto.randomBytes(8).toString('hex')}`;
    const ourVia = this.via(branch);
    if (net.isIP(ctx.remote) !== 4) {
      this.stats.refused++;
      this.log.error({ callId, from: ctx.remote }, 'cannot verify the routed source address');
      reply(503, 'Service Unavailable', [['Retry-After', '10']]);
      return;
    }
    const admission = crypto.randomBytes(16).toString('hex');
    const t = { at: Date.now(), ctx, msg, text, logger: pick.logger, ourVia, origBranch, tried: new Set([...tried, pick.logger.id]), answered: false, src, admission };
    this.txns.set(branch, t);
    this.byOrigBranch.set(origBranch, branch);
    this.dialogs.set(callId, { loggerId: pick.logger.id, logger: pick.logger, at: Date.now() });
    const list = this.placements.get(pick.logger.id) || [];
    list.push(Date.now());
    this.placements.set(pick.logger.id, list);
    this.stats.placed++;
    this.forward(text, pick.logger, ourVia, { 'X-Rec-Source': String(src.integrationId), 'X-Rec-Admission': `${admission};ip=${ctx.remote}` }, branch);
    this.log.info({ callId, logger: pick.logger.name, group: group.name, affinity: pick.affinity, retry: tried.size > 0 }, 'call placed');
  }

  /** Our Via toward loggers. */
  via(branch) {
    return `Via: SIP/2.0/${this.cfg.loggerTlsPort ? 'TLS' : 'TCP'} ${this.cfg.advertiseIp}:${this.cfg.sipPort};branch=${branch}`;
  }

  /** Request-URI of a logger, on the transport this router reaches loggers with. */
  loggerUri(logger) {
    if (this.cfg.loggerTlsPort) return `sip:recorder@${logger.address.split(':')[0]}:${this.cfg.loggerTlsPort};transport=tls`;
    return `sip:recorder@${logger.address};transport=tcp`;
  }

  /** Sends a request to a logger with our Via on top (and optional extra headers). */
  forward(text, logger, ourVia, extra, branch) {
    const sep = text.indexOf('\r\n\r\n');
    const lines = text.slice(0, sep).split('\r\n');
    const body = text.slice(sep + 4);
    const out = [lines[0].replace(/^(\S+)\s+\S+/, `$1 ${this.loggerUri(logger)}`), ourVia];
    let mf = false;
    let skip = false;
    for (const l of lines.slice(1)) {
      if (/^[ \t]/.test(l) && skip) continue;
      skip = /^x-rec-admission\s*:/i.test(l);
      if (skip) continue;
      if (/^max-forwards\s*:/i.test(l)) { mf = true; out.push(`Max-Forwards: ${Math.max(0, (parseInt(l.split(':')[1], 10) || 70) - 1)}`); } else out.push(l);
    }
    if (!mf) out.push('Max-Forwards: 69');
    for (const [k, v] of Object.entries(extra || {})) out.push(`${k}: ${v}`);
    const sock = this.conn(logger, branch);
    if (/^INVITE /.test(lines[0]) && !sip.tagOf((lines.find((l) => /^(to|t)\s*:/i.test(l)) || '').replace(/^[^:]*:/, ''))) sock.sentInvites = (sock.sentInvites || 0) + 1; // a new call
    sock.write(`${out.join('\r\n')}\r\n\r\n${body}`);
  }

  /** TCP (or TLS) connection to a logger; responses come back on it. */
  conn(logger, branch) {
    if (this.stopped) throw new Error('router stopped');
    let c = this.loggerConns.get(logger.id);
    if (c && !c.sock.destroyed && c.address === logger.address) return c.sock;
    const [host, port] = logger.address.split(':');
    const sock = this.cfg.loggerTlsPort
      ? tls.connect({ host, port: Number(this.cfg.loggerTlsPort), ...this.loggerTlsOpts, ...(net.isIP(host) ? {} : { servername: host }) })
      : net.connect({ host, port: Number(port) });
    sock.setNoDelay(true);
    const framer = new sip.StreamFramer((t) => this.onLoggerText(t, logger, sock));
    this.heard.set(logger.id, Date.now());
    sock.on('data', (d) => { this.heard.set(logger.id, Date.now()); framer.push(d); }); // anything from the logger shows it is alive
    sock.on('error', (err) => {
      this.log.warn({ logger: logger.name, err: err.message }, 'logger unreachable');
      // re-place INVITEs still waiting on this logger
      for (const [b, t] of this.txns) {
        if (t.logger.id === logger.id && !t.answered && !t.replaced) {
          t.replaced = true;
          this.txns.delete(b);
          const reply = (status, reason, extra = []) => t.ctx.send(sip.buildResponse(t.msg, status, reason, { extra }));
          this.placeInvite(t.text, t.msg, t.ctx, reply, t.tried);
        }
      }
    });
    sock.on('close', () => {
      if (this.loggerConns.get(logger.id) && this.loggerConns.get(logger.id).sock === sock) this.loggerConns.delete(logger.id);
      this.failover.suspect(logger.id); // calls placed there: check the logger now
    });
    this.loggerConns.set(logger.id, { sock, address: logger.address });
    void branch;
    return sock;
  }

  /** A response from a logger: strip our Via and pass it back to the source. */
  onLoggerText(text, logger, sock) {
    let msg;
    try { msg = sip.parseMessage(text); } catch { return; }
    if (msg.isRequest) return;
    if (logger) this.noteLoad(logger.id, msg, sock);
    if (this.failover.onLoggerResponse(msg)) return; // probes and takeovers
    const branch = sip.branchOf(sip.headers(msg, 'via')[0]);
    const t = this.txns.get(branch);
    if (!t) return;
    if (msg.status === 100) return; // we already sent our own 100 Trying
    if (t.src && !t.replaced && (msg.status === 503 || msg.status === 500)) {
      // the logger is full or failed to set the call up: try the next logger instead of failing the call
      t.replaced = true;
      this.txns.delete(branch);
      this.stats.overflow = (this.stats.overflow || 0) + 1;
      if (msg.status === 503) this.busyUntil.set(t.logger.id, Date.now() + BUSY_SKIP_MS); // full: skip it for a moment
      const reply = (status, reason, extra = []) => t.ctx.send(sip.buildResponse(t.msg, status, reason, { extra }));
      this.placeInvite(t.text, t.msg, t.ctx, reply, t.tried);
      return;
    }
    if (t.src && t.src.sourceAdmission === 1 && msg.status >= 200 && msg.status < 300 &&
        sip.header(msg, 'x-rec-admission') !== t.admission) {
      t.replaced = true;
      this.txns.delete(branch);
      this.log.error({ logger: t.logger.name, callId: sip.header(t.msg, 'call-id') }, 'logger did not confirm source readiness — refusing its answer');
      this.abortUnverified(t, msg);
      const reply = (status, reason, extra = []) => t.ctx.send(sip.buildResponse(t.msg, status, reason, { extra }));
      this.placeInvite(t.text, t.msg, t.ctx, reply, t.tried);
      return;
    }
    t.answered = true;
    // a call this router placed is now up: note what moving it would need if its logger fails
    if (t.src && msg.status >= 200 && msg.status < 300 && (sip.cseqOf(msg) || {}).method === 'INVITE') this.failover.remember(t, msg);
    const sep = text.indexOf('\r\n\r\n');
    const lines = text.slice(0, sep).split('\r\n');
    const i = lines.findIndex((l) => /^(via|v)\s*:/i.test(l));
    if (i > 0) {
      // our Via is the first value of the first Via header; drop it (keep any others on the same line)
      const vals = lines[i].slice(lines[i].indexOf(':') + 1).split(/,(?=\s*SIP\/)/);
      if (vals.length > 1) lines[i] = `Via: ${vals.slice(1).join(',').trim()}`; else lines.splice(i, 1);
    }
    t.ctx.send(`${lines.join('\r\n')}\r\n\r\n${text.slice(sep + 4)}`);
  }

  abortUnverified(t, msg) {
    const from = sip.header(t.msg, 'from');
    const to = sip.header(msg, 'to');
    const callId = sip.header(t.msg, 'call-id');
    const seq = (sip.cseqOf(t.msg) || {}).seq;
    if (!from || !to || !callId || !seq) {
      this.log.error({ logger: t.logger.name, callId }, 'cannot close an unverified logger answer: missing dialog fields');
      return;
    }
    try {
      for (const [method, number] of [['ACK', seq], ['BYE', seq + 1]]) {
        this.conn(t.logger).write([`${method} ${this.loggerUri(t.logger)} SIP/2.0`,
          this.via(`z9hG4bK${crypto.randomBytes(8).toString('hex')}`), 'Max-Forwards: 70',
          `From: ${from}`, `To: ${to}`, `Call-ID: ${callId}`, `CSeq: ${number} ${method}`,
          ...(method === 'BYE' ? ['X-Rec-Discard: 1'] : []),
          'Content-Length: 0', '', ''].join('\r\n'));
      }
    } catch (err) {
      this.log.error({ logger: t.logger.name, callId, err: err.message }, 'could not close unverified logger answer');
    }
  }

  cancel(text, msg, ctx, reply) {
    const ourBranch = this.byOrigBranch.get(sip.branchOf(sip.headers(msg, 'via')[0]));
    reply(200, 'OK');
    if (!ourBranch) return;
    const t = this.txns.get(ourBranch);
    if (!t) return;
    // CANCEL must carry the same branch as the INVITE it cancels at this hop
    this.forward(text, t.logger, t.ourVia, null);
  }

  /** In-dialog request sent to the router by mistake: pass it on statelessly. */
  relay(text, msg, ctx, d) {
    const branch = `z9hG4bK${crypto.randomBytes(8).toString('hex')}`;
    const ourVia = this.via(branch);
    this.txns.set(branch, { at: Date.now(), ctx, msg, text, logger: d.logger, ourVia, origBranch: null, tried: new Set(), answered: false });
    d.at = Date.now();
    if (msg.method === 'BYE') this.failover.forget(sip.header(msg, 'call-id'));
    this.forward(text, d.logger, ourVia, null, branch);
  }

  stop() {
    this.stopped = true; // no reconnects or probes from here on
    this.failover.stop();
    if (this.vrc) this.vrc.stop();
    clearInterval(this.viewTimer);
    clearInterval(this.gcTimer);
    for (const c of this.loggerConns.values()) c.sock.destroy();
    if (this.udp) this.udp.close();
    if (this.tcp) this.tcp.close();
    if (this.tls) this.tls.close();
  }
}

module.exports = { Router };
