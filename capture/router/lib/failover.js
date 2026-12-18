'use strict';
/**
 * Mid-call failover: when a logger fails, the calls it was recording are moved to another logger and the
 * source (CUCM or the SBC) is asked to send the audio there — the same thing Verint's Integration Service does
 * for Cisco DMS. Without it, the rest of those calls would not be recorded.
 *
 * The router stays out of calls (no Record-Route); for this it keeps a note of each call it placed: the source's
 * INVITE and the logger's answer, nothing else. Each logger that holds such calls is probed every 2 s (OPTIONS):
 *   - no answer three times running (about 6 s) and its connection gone, or a different X-Rec-Instance (the logger
 *     restarted and lost its calls) → the logger has failed
 *   - while its connection is still open, missed probes alone are not enough: a busy logger (a burst of calls,
 *     decoding) answers late. It has failed only when nothing at all has come from it for BUSY_GRACE_MS.
 *   - its connection dropping triggers a probe at once
 * Then, for the calls the console says that logger was recording at its last heartbeat:
 *   1. the source's original INVITE is sent to another logger in the group, marked X-Rec-Takeover with the call's
 *      dialog tag and SDP origin, so the new logger continues the same dialog (both legs of a Cisco call together);
 *   2. the router re-INVITEs the source within the call's dialog, offering the new logger's media address and
 *      Contact, so the audio, and later the BYE, go to the new logger;
 *   3. if the source refuses (e.g. the call has just ended, 481), the new logger is told to discard the takeover.
 * The failed logger's part of the call is kept in its spool and archived when it comes back: the call is then
 * recorded in two segments, linked by their Call-ID. A router restart forgets its notes; calls placed before it
 * cannot be moved (they are still recorded on their logger).
 */
const crypto = require('crypto');
const net = require('net');
const tls = require('tls');
const sip = require('../../common/sip');
const { parseCiscoLeg, pairKey } = require('../../common/cisco');

// planned moves (a logger put into maintenance): a few at a time with a pause between them, so new calls still come
// first; the old logger keeps recording until the source has switched (make-before-break), then it is released
const PLANNED_PARALLEL = 2;
const PLANNED_GAP_MS = 250;
const OVERLAP_MS = 2000;
const PLANNED_TRIES = 3;
const PLANNED_RETRY_MS = 60000;
const PROBE_EVERY_MS = 2000;
const PROBE_TIMEOUT_MS = 2000;
const MISSES = 3;
const BUSY_GRACE_MS = 20000; // silence on an open connection before a logger counts as failed
const KEEP_MS = 12 * 3600 * 1000;
const PARALLEL = 8;
const ANSWER_TIMEOUT_MS = 10000;

const branch = () => `z9hG4bK${crypto.randomBytes(8).toString('hex')}`;
const bodyOf = (text) => { const i = text.indexOf('\r\n\r\n'); return i < 0 ? '' : text.slice(i + 4); };
const sdpOf = (msg) => {
  const ct = sip.header(msg, 'content-type') || '';
  if (/multipart/i.test(ct)) { const p = sip.parseMultipart(ct, msg.body).find((x) => x.type.toLowerCase() === 'application/sdp'); return p ? p.content : ''; }
  return /application\/sdp/i.test(ct) ? msg.body : '';
};
const origin = (sdp) => { const m = /^o=(\S+) (\S+) (\d+) /m.exec(sdp || ''); return m ? { user: m[1], sess: m[2], ver: Number(m[3]) } : null; };

class Failover {
  constructor(router) {
    this.r = router;
    this.calls = new Map();     // Call-ID -> what is needed to move the call
    this.instances = new Map(); // logger id -> its X-Rec-Instance
    this.misses = new Map();    // logger id -> probes unanswered in a row
    this.waiting = new Map();   // our branch -> { resolve, timer } (probes, takeovers, re-INVITEs)
    this.moving = new Set();    // logger ids being failed over
    this.slow = new Set();      // logger ids missing probes while still connected (busy)
    this.evacuating = new Set(); // logger ids whose calls are being moved off for maintenance
    this.tried = new Map();      // Call-ID -> { n, until }: planned moves that did not happen, retried a few times
    this.stats = { moved: 0, notMoved: 0, failovers: 0, handedOver: 0, notHandedOver: 0 };
  }

  start() {
    this.timer = setInterval(() => this.probeAll(), PROBE_EVERY_MS);
  }

  stop() {
    clearInterval(this.timer);
    for (const w of this.waiting.values()) clearTimeout(w.timer);
  }

  /** A logger answered a call this router placed: keep what a move would need. */
  remember(t, res) {
    const inv = t.msg;
    const callId = sip.header(inv, 'call-id');
    const c = parseCiscoLeg(sip.header(inv, 'from'));
    const sdp = sdpOf(res);
    const instance = sip.header(res, 'x-rec-instance');
    this.calls.set(callId, {
      callId, at: Date.now(), loggerId: t.logger.id, logger: t.logger, ctx: t.ctx, src: t.src, inviteText: t.text, inviteMsg: inv,
      from: sip.header(inv, 'from'), to: sip.header(res, 'to'), toTag: sip.tagOf(sip.header(res, 'to')),
      contactUri: sip.uriOf(sip.header(inv, 'contact') || '') || inv.uri, cseq: (sip.cseqOf(inv) || {}).seq || 1,
      origin: origin(sdp), localCseq: 0, ciscoKey: c ? `${t.src.groupId}:${pairKey(c)}` : null,
    });
    if (instance && !this.instances.has(t.logger.id)) this.instances.set(t.logger.id, instance);
  }

  forget(callId) { this.calls.delete(callId); }

  /** Responses for our own requests (probes, takeovers) on logger connections. @returns true if handled */
  onLoggerResponse(msg) {
    const w = this.waiting.get(sip.branchOf(sip.headers(msg, 'via')[0]));
    if (!w) return false;
    if (msg.status < 200) return true;
    this.waiting.delete(sip.branchOf(sip.headers(msg, 'via')[0]));
    clearTimeout(w.timer);
    w.resolve(msg);
    return true;
  }

  /** Responses from a source (to our re-INVITEs). @returns true if handled */
  onSourceResponse(msg) { return this.onLoggerResponse(msg); }

  /** A logger's connection dropped: check it now. */
  suspect(loggerId) {
    if (this.r.stopped) return;
    if ([...this.calls.values()].some((c) => c.loggerId === loggerId)) this.probe(loggerId);
  }

  sourceStillRouted(c) {
    const remote = c.ctx && c.ctx.remote;
    if (!remote || !c.src) return false;
    const current = this.r.sourceOf(remote);
    return !!current && String(current.groupId) === String(c.src.groupId) &&
      String(current.integrationId) === String(c.src.integrationId);
  }

  wait(b, ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.waiting.delete(b); resolve(null); }, ms);
      this.waiting.set(b, { resolve, timer });
    });
  }

  probeAll() {
    const now = Date.now();
    const loggers = new Set();
    for (const c of this.calls.values()) {
      if (now - c.at > KEEP_MS) { this.calls.delete(c.callId); continue; }
      loggers.add(c.loggerId);
    }
    // every logger the router can place on is asked too: its answer carries its call count (X-Rec-Load)
    for (const g of (this.r.view ? this.r.view.groups : [])) for (const l of g.loggers) loggers.add(l.id);
    for (const id of loggers) this.probe(id);
  }

  async probe(loggerId) {
    if (this.r.stopped) return;
    if (this.moving.has(loggerId) || this[`probing${loggerId}`]) return;
    const c = [...this.calls.values()].find((x) => x.loggerId === loggerId);
    const logger = c ? c.logger : this.r.loggerById(loggerId); // a logger holding none of this router's calls is asked for its load
    if (!logger) return;
    this[`probing${loggerId}`] = true;
    try {
      const b = branch();
      const { advertiseIp } = this.r.cfg;
      const text = [`OPTIONS ${this.r.loggerUri(logger)} SIP/2.0`, this.r.via(b),
        'Max-Forwards: 70', `From: <sip:router@${advertiseIp}>;tag=${sip.newTag()}`, `To: <sip:recorder@${logger.address}>`,
        `Call-ID: probe-${crypto.randomBytes(6).toString('hex')}`, 'CSeq: 1 OPTIONS', 'Content-Length: 0', '', ''].join('\r\n');
      const answered = this.wait(b, PROBE_TIMEOUT_MS);
      try { this.r.conn(logger).write(text); } catch { /* counted as a miss */ }
      const res = await answered;
      if (!res) {
        const n = (this.misses.get(loggerId) || 0) + 1;
        this.misses.set(loggerId, n);
        if (n < MISSES || !c) return; // nothing of this router's to move
        const conn = this.r.loggerConns.get(loggerId);
        const open = conn && !conn.sock.destroyed && conn.sock.readyState === 'open';
        const silentMs = Date.now() - (this.r.heard.get(loggerId) || 0);
        if (open && silentMs < BUSY_GRACE_MS) {
          // connected and still sending something (late answers, responses): busy, not dead
          if (!this.slow.has(loggerId)) {
            this.slow.add(loggerId);
            this.r.log.warn({ logger: logger.name, missed: n, lastHeardMs: silentMs }, 'logger slow to answer probes — busy, not failed over (its connection is open and it is still sending)');
          }
          return;
        }
        this.failed(loggerId, open ? `nothing from it for ${Math.round(silentMs / 1000)} s (${n} probes unanswered)` : `no answer to ${n} probes, connection lost`);
        return;
      }
      this.misses.set(loggerId, 0);
      if (this.slow.delete(loggerId)) this.r.log.info({ logger: logger.name }, 'logger answering probes again');
      const inst = sip.header(res, 'x-rec-instance');
      const known = this.instances.get(loggerId);
      if (known && inst && inst !== known && c) this.failed(loggerId, 'it restarted and lost its calls');
      else if (inst && (!known || !c)) this.instances.set(loggerId, inst);
    } finally {
      this[`probing${loggerId}`] = false;
    }
  }

  /** A logger failed: move the calls it was recording. */
  async failed(loggerId, reason) {
    if (this.moving.has(loggerId)) return;
    this.moving.add(loggerId);
    this.stats.failovers++;
    try {
      let live = null;
      try { live = new Set((await this.r.client.liveCalls(loggerId)).callIds || []); } catch { /* console unreachable: use the recent notes */ }
      const mine = [...this.calls.values()].filter((c) => c.loggerId === loggerId);
      const victims = mine.filter((c) => (live ? live.has(c.callId) : Date.now() - c.at < 4 * 3600 * 1000));
      for (const c of mine) if (!victims.includes(c)) this.calls.delete(c.callId);
      const name = mine[0] ? mine[0].logger.name : `#${loggerId}`;
      this.r.log.error({ logger: name, reason, calls: victims.length }, `LOGGER FAILED — moving its calls to other loggers (${reason})`);
      // both legs of a Cisco call go to the same new logger
      const groups = new Map();
      for (const c of victims) { const k = c.ciscoKey || c.callId; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(c); }
      const queue = [...groups.values()];
      const worker = async () => {
        for (let g = queue.shift(); g; g = queue.shift()) {
          const first = g[0];
          if (g.some((c) => !this.sourceStillRouted(c))) {
            this.stats.notMoved += g.length;
            this.r.log.error({ callIds: g.map((x) => x.callId) }, 'source is no longer routed or cannot be verified — failed call cannot be safely moved');
            g.forEach((x) => this.calls.delete(x.callId));
            continue;
          }
          const group = this.r.view && this.r.view.groups.find((x) => x.id === first.src.groupId);
          const pick = group && this.r.choose(group, first.inviteMsg, new Set([loggerId]));
          if (!pick) {
            this.stats.notMoved += g.length;
            this.r.log.error({ callIds: g.map((x) => x.callId), group: group && group.name }, 'no logger to move the call to — the rest of it is not recorded');
            g.forEach((x) => this.calls.delete(x.callId));
            continue;
          }
          if (first.ciscoKey) this.r.affinity.set(first.ciscoKey, { loggerId: pick.logger.id, at: Date.now() });
          for (const c of g) await this.move(c, pick.logger).catch((err) => this.r.log.error({ callId: c.callId, err: err.message }, 'moving a call failed'));
        }
      };
      await Promise.all(Array.from({ length: PARALLEL }, worker));
    } finally {
      this.instances.delete(loggerId);
      this.misses.delete(loggerId);
      this.moving.delete(loggerId);
    }
  }

  /**
   * Moves one call (one SIP dialog) to logger `nl`. @returns {Promise<boolean>} true once the source sends there
   * @param {{planned?:boolean}} [o]  planned: the old logger is alive (maintenance), not failed
   */
  async move(c, nl, o = {}) {
    const { advertiseIp, sipPort } = this.r.cfg;
    if (!this.sourceStillRouted(c)) throw new Error('source is no longer routed or cannot be verified');
    const source = this.r.sourceOf(c.ctx.remote);
    const admission = crypto.randomBytes(16).toString('hex');
    // the CSeq of our re-INVITE in the call's dialog; the new logger numbers its own requests (a BYE) after it,
    // so the source never sees a CSeq go backwards
    const seq = ++c.localCseq;
    // 1. the new logger takes the call over, keeping its dialog tag and SDP origin
    const b1 = branch();
    const take = `tag=${c.toTag}; from=${c.loggerId}${c.origin ? `; sess=${c.origin.sess}; ver=${c.origin.ver}` : ''}; lcseq=${seq}${o.planned ? '; planned=1' : ''}`;
    const answered = this.wait(b1, ANSWER_TIMEOUT_MS);
    this.r.forward(c.inviteText, nl, this.r.via(b1), {
      'X-Rec-Takeover': take, 'X-Rec-Source': String(c.src.integrationId || ''),
      'X-Rec-Admission': `${admission};ip=${c.ctx.remote}`,
    });
    const res = await answered;
    if (!res || res.status >= 300) throw new Error(`the new logger ${nl.name} did not take the call (${res ? res.status : 'no answer'})`);
    if (source.sourceAdmission === 1 && sip.header(res, 'x-rec-admission') !== admission) {
      this.r.abortUnverified({ logger: nl, msg: c.inviteMsg }, res);
      throw new Error(`the new logger ${nl.name} did not confirm source readiness`);
    }
    const toNew = sip.header(res, 'to');
    this.r.conn(nl).write([`ACK ${this.r.loggerUri(nl)} SIP/2.0`, this.r.via(branch()),
      'Max-Forwards: 70', `From: ${c.from}`, `To: ${toNew}`, `Call-ID: ${c.callId}`, `CSeq: ${c.cseq} ACK`, 'Content-Length: 0', '', ''].join('\r\n'));
    // 2. re-INVITE the source in the call's dialog: new media address, new Contact
    const sdp = sdpOf(res);
    const b2 = branch();
    const udp = c.ctx.transport === 'udp';
    const proto = c.ctx.transport === 'tls' ? 'TLS' : udp ? 'UDP' : 'TCP';
    // the new logger's own Contact: it names its TLS address when the source signals over TLS
    const contact = sip.header(res, 'contact') || `<sip:recorder@${nl.address};transport=tcp>`;
    const reinvite = [`INVITE ${c.contactUri} SIP/2.0`, `Via: SIP/2.0/${proto} ${advertiseIp}:${sipPort};branch=${b2}${udp ? ';rport' : ''}`,
      'Max-Forwards: 70', `From: ${c.to}`, `To: ${c.from}`, `Call-ID: ${c.callId}`, `CSeq: ${seq} INVITE`,
      `Contact: ${contact}`, 'Allow: INVITE, ACK, BYE, CANCEL, OPTIONS, UPDATE', 'Supported: timer',
      'Content-Type: application/sdp', `Content-Length: ${Buffer.byteLength(sdp)}`, '', sdp].join('\r\n');
    const accepted = this.wait(b2, ANSWER_TIMEOUT_MS);
    this.toSource(c, reinvite, udp);
    const sres = await accepted;
    if (!sres || sres.status >= 300) {
      // the source refused (the call may have just ended): drop the takeover on the new logger
      this.r.conn(nl).write([`BYE ${this.r.loggerUri(nl)} SIP/2.0`, this.r.via(branch()),
        'Max-Forwards: 70', `From: ${c.from}`, `To: ${toNew}`, `Call-ID: ${c.callId}`, `CSeq: ${c.cseq + 1000} BYE`, 'X-Rec-Discard: 1', 'Content-Length: 0', '', ''].join('\r\n'));
      if (!o.planned) { this.calls.delete(c.callId); this.stats.notMoved++; }
      this.r.log.warn({ callId: c.callId, status: sres ? sres.status : 'no answer', planned: !!o.planned },
        o.planned ? 'the source did not accept the move — the call stays on its logger' : 'the source did not accept the move — takeover discarded');
      return false;
    }
    this.toSource(c, [`ACK ${sip.uriOf(sip.header(sres, 'contact') || '') || c.contactUri} SIP/2.0`,
      `Via: SIP/2.0/${proto} ${advertiseIp}:${sipPort};branch=${branch()}${udp ? ';rport' : ''}`, 'Max-Forwards: 70',
      `From: ${c.to}`, `To: ${sip.header(sres, 'to')}`, `Call-ID: ${c.callId}`, `CSeq: ${seq} ACK`, 'Content-Length: 0', '', ''].join('\r\n'), udp);
    const old = c.logger.name;
    Object.assign(c, { loggerId: nl.id, logger: nl, at: Date.now(), origin: origin(sdp) || c.origin });
    const inst = sip.header(res, 'x-rec-instance');
    if (inst && !this.instances.has(nl.id)) this.instances.set(nl.id, inst);
    this.r.dialogs.set(c.callId, { loggerId: nl.id, logger: nl, at: Date.now() });
    this.calls.set(c.callId, c); // a call learnt from its logger (planned move) can be moved again later
    if (o.planned) {
      this.stats.handedOver++;
      this.r.log.info({ callId: c.callId, from: old, to: nl.name }, 'call moved to another logger for maintenance — recording continues');
      return true;
    }
    this.stats.moved++;
    this.r.log.warn({ callId: c.callId, from: old, to: nl.name }, 'call moved to another logger — recording continues');
    return true;
  }

  /**
   * Planned maintenance: moves every SIPREC call off a logger the console has put into draining / maintenance with
   * "move calls" set, without losing audio (make-before-break):
   *   1. INFO X-Rec-Handover: prepare → the logger answers with the call (its INVITE plus what it knows by now) and
   *      stops itself from ending the call with the source; 409 = another router is moving it, or a Cisco call
   *   2. the call is taken over by another logger in the group and the source is re-INVITEd there (move above)
   *   3. after a short overlap, BYE X-Rec-Moved tells the old logger its part is finished (the source is not told)
   *   A move that does not happen is called off (INFO cancel) and retried later, a few times; after that the call
   *   finishes on its logger as it would with a plain drain. A planned move requires this router to have placed the
   *   call, so its original source address can be checked against the current placement view.
   */
  evacuate(member) {
    const id = Number(member.id);
    if (this.r.stopped || this.evacuating.has(id) || this.moving.has(id)) return;
    this.evacuating.add(id);
    (async () => {
      let callIds = [];
      try { callIds = (await this.r.client.liveCalls(id)).callIds || []; } catch { return; } // console unreachable: next view
      const now = Date.now();
      const queue = callIds.filter((cid) => { const t = this.tried.get(cid); return !t || (t.n < PLANNED_TRIES && t.until < now); });
      if (!queue.length) return;
      this.r.log.info({ logger: member.name, calls: queue.length }, 'logger in maintenance — moving its calls to other loggers');
      const worker = async () => {
        for (let cid = queue.shift(); cid && !this.r.stopped; cid = queue.shift()) {
          await this.planned(cid, member).catch((err) => this.r.log.warn({ callId: cid, err: err.message }, 'planned move failed — the call stays on its logger'));
          await new Promise((r) => setTimeout(r, PLANNED_GAP_MS));
        }
      };
      await Promise.all(Array.from({ length: PLANNED_PARALLEL }, worker));
    })().finally(() => this.evacuating.delete(id));
  }

  /** A request to a logger outside any call this router placed (INFO / BYE). @returns the answer, or null */
  async ask(logger, lines, ms = ANSWER_TIMEOUT_MS) {
    const b = branch();
    const text = [lines[0], this.r.via(b), 'Max-Forwards: 70', ...lines.slice(1), 'Content-Length: 0', '', ''].join('\r\n');
    const answered = this.wait(b, ms);
    try { this.r.conn(logger).write(text); } catch { return null; }
    return answered;
  }

  noteTried(callId) {
    const t = this.tried.get(callId) || { n: 0 };
    t.n++;
    t.until = Date.now() + PLANNED_RETRY_MS * 2 ** (t.n - 1);
    this.tried.set(callId, t);
    if (this.tried.size > 20000) this.tried.delete(this.tried.keys().next().value);
    return t.n;
  }

  async planned(callId, from) {
    const logger = this.r.loggerById(Number(from.id)) || from;
    const me = `${this.r.cfg.advertiseIp}:${this.r.cfg.sipPort}`;
    const head = (method) => [`${method} ${this.r.loggerUri(logger)} SIP/2.0`, `From: <sip:router@${this.r.cfg.advertiseIp}>;tag=${sip.newTag()}`,
      `To: <sip:recorder@${logger.address}>`, `Call-ID: ${callId}`, `CSeq: 1 ${method}`];
    // 1. ask the logger for the call
    const res = await this.ask(logger, [...head('INFO'), `X-Rec-Handover: prepare; by=${me}`]);
    if (!res || res.status !== 200) {
      // 481: ended meanwhile; 409: a Cisco call, or another router has it in hand
      if (!res || res.status !== 481) this.noteTried(callId);
      return;
    }
    let info;
    try { info = JSON.parse(res.body); } catch { this.noteTried(callId); return; }
    const cancel = () => this.ask(logger, [...head('INFO'), `X-Rec-Handover: cancel; by=${me}`], 3000);
    const group = this.r.view && this.r.view.groups.find((g) => (g.members || []).some((m) => Number(m.id) === Number(logger.id)));
    const known = this.calls.get(callId);
    if (!known || !group || !this.sourceStillRouted(known) || String(known.src.groupId) !== String(group.id)) {
      await cancel();
      this.noteTried(callId);
      this.r.log.warn({ callId, logger: logger.name }, 'source is no longer routed or cannot be verified — the call stays on its logger');
      return;
    }
    const inviteMsg = sip.parseMessage(info.invite);
    const pick = group && this.r.choose(group, inviteMsg, new Set([Number(logger.id)]));
    if (!pick) {
      await cancel();
      const n = this.noteTried(callId);
      this.r.log.warn({ callId, logger: logger.name, group: group && group.name, attempt: n }, 'no other logger with room for a planned move — the call stays where it is for now');
      return;
    }
    // what this router already knows of the call (the source's open connection) is used when there is any
    const c = {
      callId, at: Date.now(), loggerId: Number(logger.id), logger, src: { groupId: group.id, integrationId: info.sourceIntegrationId || (known && known.src.integrationId) || null },
      inviteText: info.invite, inviteMsg, from: info.from, to: info.to, toTag: info.toTag, contactUri: info.contact,
      cseq: info.cseq, origin: info.origin, localCseq: Math.max(Number(info.localCseq) || 0, known ? known.localCseq : 0),
      ctx: known && known.ctx ? known.ctx : this.sourceCtx(info), ciscoKey: null,
    };
    let ok = false;
    try { ok = await this.move(c, pick.logger, { planned: true }); } catch (err) { this.r.log.warn({ callId, err: err.message }, 'planned move: the new logger did not take the call'); }
    if (!ok) {
      await cancel();
      const n = this.noteTried(callId);
      if (n >= PLANNED_TRIES) {
        this.stats.notHandedOver++;
        this.r.log.warn({ callId, logger: logger.name }, `call could not be moved after ${n} attempts — it finishes on its logger`);
      }
      return;
    }
    this.tried.delete(callId);
    // 3. the source sends to the new logger now; packets already on their way still reach the old one
    await new Promise((r) => setTimeout(r, OVERLAP_MS));
    const bye = await this.ask(logger, [`BYE ${this.r.loggerUri(logger)} SIP/2.0`, `From: ${info.from}`, `To: ${info.to}`, `Call-ID: ${callId}`,
      `CSeq: ${(Number(info.cseq) || 1) + 1000} BYE`, `X-Rec-Moved: ${pick.logger.id}`], 5000);
    if (!bye || bye.status >= 300) this.r.log.warn({ callId, logger: logger.name, status: bye ? bye.status : 'no answer' }, 'old logger did not confirm the release — it closes the call when its audio stops');
  }

  /** How to reach a call's source with no connection of ours: its Contact, over the transport it uses. */
  sourceCtx(info) {
    const uri = String(info.contact || '');
    const t = ((/;transport=(\w+)/i.exec(uri) || [])[1] || info.sourceTransport || 'udp').toLowerCase();
    if (t !== 'udp' || !this.r.udp) return { transport: /^sips:/i.test(uri) ? 'tls' : (t === 'udp' ? 'tcp' : t), sock: null, send: () => {} };
    const m = /^sips?:(?:[^@]+@)?([^;:>]+)(?::(\d+))?/i.exec(uri);
    const host = m ? m[1] : null;
    const port = m && m[2] ? Number(m[2]) : 5060;
    return { transport: 'udp', remote: host, send: (x) => { if (host) this.r.udp.send(Buffer.from(x), port, host); } };
  }

  /** Sends to the call's source: on its own connection if still open, otherwise a new one to its Contact. */
  toSource(c, text, udp) {
    if (udp || (c.ctx.sock && !c.ctx.sock.destroyed)) { c.ctx.send(text); return; }
    const m = /^(sips?):(?:[^@]+@)?([^;:>]+)(?::(\d+))?/i.exec(c.contactUri || '');
    if (!m) return;
    const secure = c.ctx.transport === 'tls' || /^sips$/i.test(m[1]) || /;transport=tls/i.test(c.contactUri);
    const host = m[2];
    const port = Number(m[3] || (secure ? 5061 : 5060));
    // the source's certificate is checked against tlsCa when given (CUCM's own CA, or the SBC's)
    const opts = this.r.cfg.tlsCa ? { ca: require('fs').readFileSync(this.r.cfg.tlsCa) } : { rejectUnauthorized: false };
    const sock = secure ? tls.connect({ host, port, minVersion: 'TLSv1.2', ...opts, ...(net.isIP(host) ? {} : { servername: host }) }) : net.connect({ host, port });
    const transport = secure ? 'tls' : 'tcp';
    sock.setNoDelay(true);
    const framer = new sip.StreamFramer((t) => this.r.onText(t, { transport, remote: host, sock, send: (x) => { if (!sock.destroyed) sock.write(x); } }));
    sock.on('data', (d) => framer.push(d));
    sock.on('error', () => {});
    c.ctx = { transport, remote: host, sock, send: (x) => { if (!sock.destroyed) sock.write(x); } };
    sock.write(text);
  }
}

module.exports = { Failover };
