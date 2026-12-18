'use strict';
/**
 * One simulated SIPREC recording session, acting as the SRC (the SBC):
 * INVITE with multipart SDP + RFC 7865 metadata, two sendonly RTP streams,
 * optional hold/resume and periodic refresh re-INVITEs, then BYE.
 */
const { EventEmitter } = require('events');
const crypto = require('crypto');
const transform = require('sdp-transform');
const sip = require('./sip');
const g711 = require('./g711');
const { RtpStream } = require('./rtp-stream');

const T1 = 500;
const T2 = 4000;
const TX_TIMEOUT = 32000;
const LABELS = ['1', '2'];

const b64id = () => crypto.randomBytes(16).toString('base64');

class SiprecCall extends EventEmitter {
  /**
   * @param {object} o
   * @param {number} o.index
   * @param {import('./sip').ClientTransport} o.transport
   * @param {{host:string, port:number, user:string}} o.target
   * @param {string} o.localIp
   * @param {'pcma'|'pcmu'} o.codec
   * @param {Array<{read(n:number):Int16Array, label:string}>} o.sources  one per stream label
   * @param {Array<{aor:string, name:string}>} o.participants  [local/trader, remote/counterparty]
   * @param {number} o.durationMs   0 = until stop()
   * @param {number} [o.holdAtMs] @param {number} [o.holdForMs] @param {number} [o.refreshMs]
   * @param {number} [o.loss] @param {number} [o.reorder]
   * @param {import('./rtp-stream').Scheduler} o.scheduler
   * @param {(line:string)=>void} o.log
   */
  constructor(o) {
    super();
    this.o = o;
    this.callId = `${sip.rand(10)}@siprec-sim`;
    this.fromTag = sip.newTag();
    this.toTag = null;
    this.cseq = 0;
    this.tx = new Map();
    this.timers = [];
    this.sdpSessionId = Date.now();
    this.sdpVersion = 0;
    this.direction = 'sendonly';
    this.ended = false;
    this.summary = { callId: this.callId, index: o.index, holds: 0, refreshes: 0, remoteBye: false };
    this.meta = {
      sessionId: b64id(),
      participants: o.participants.map((p) => ({ ...p, id: b64id() })),
      streams: LABELS.map((label) => ({ label, id: b64id() })),
    };
    const t = o.target;
    this.requestUri = `sip:${t.user}@${t.host}:${t.port}${o.transport.transport === 'tcp' ? ';transport=tcp' : ''}`;
    this.remoteTarget = this.requestUri;
    this.streams = LABELS.map((label, i) => new RtpStream({
      label, codec: o.codec, source: o.sources[i], loss: o.loss, reorder: o.reorder, localIp: o.localIp,
    }));
  }

  log(line) { this.o.log(`[call ${this.o.index}] ${line}`); }

  // ---------------------------------------------------------------- bodies

  buildSdp() {
    const { localIp, codec } = this.o;
    const pt = g711.PAYLOAD_TYPE[codec];
    this.sdpVersion++;
    const lines = [
      'v=0',
      `o=siprec-sim ${this.sdpSessionId} ${this.sdpVersion} IN IP4 ${localIp}`,
      's=SIPREC',
      `c=IN IP4 ${localIp}`,
      't=0 0',
    ];
    for (const s of this.streams) {
      lines.push(
        `m=audio ${s.localPort} RTP/AVP ${pt} 101`,
        `a=rtpmap:${pt} ${g711.RTPMAP[codec]}`,
        'a=rtpmap:101 telephone-event/8000',
        'a=fmtp:101 0-15',
        'a=ptime:20',
        `a=label:${s.label}`,
        `a=${this.direction}`,
      );
    }
    return `${lines.join('\r\n')}\r\n`;
  }

  /** RFC 7865 metadata: participant i sends stream i and receives the other. */
  buildMetadata() {
    const m = this.meta;
    const now = new Date().toISOString();
    const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
    const parts = m.participants.map((p) => [
      `  <participant participant_id="${p.id}">`,
      `    <nameID aor="${esc(p.aor)}"><name xml:lang="en">${esc(p.name)}</name></nameID>`,
      '  </participant>',
    ].join('\r\n'));
    const streams = m.streams.map((s) => [
      `  <stream stream_id="${s.id}" session_id="${m.sessionId}">`,
      `    <label>${s.label}</label>`,
      '  </stream>',
    ].join('\r\n'));
    const assoc = m.participants.map((p, i) => [
      `  <participantsessionassoc participant_id="${p.id}" session_id="${m.sessionId}">`,
      `    <associate-time>${now}</associate-time>`,
      '  </participantsessionassoc>',
      `  <participantstreamassoc participant_id="${p.id}">`,
      `    <send>${m.streams[i].id}</send>`,
      `    <recv>${m.streams[1 - i].id}</recv>`,
      '  </participantstreamassoc>',
    ].join('\r\n'));
    return [
      '<?xml version="1.0" encoding="UTF-8"?>',
      "<recording xmlns='urn:ietf:params:xml:ns:recording:1'>",
      '  <datamode>complete</datamode>',
      `  <session session_id="${m.sessionId}">`,
      `    <sipSessionID>${esc(this.callId)}</sipSessionID>`,
      `    <start-time>${now}</start-time>`,
      '  </session>',
      ...parts,
      ...streams,
      ...assoc,
      '</recording>',
      '',
    ].join('\r\n');
  }

  buildBody() {
    const boundary = `sim${sip.rand(6)}`;
    const body = [
      `--${boundary}`,
      'Content-Type: application/sdp',
      '',
      this.buildSdp(),
      `--${boundary}`,
      'Content-Type: application/rs-metadata+xml',
      'Content-Disposition: recording-session',
      '',
      this.buildMetadata(),
      `--${boundary}--`,
      '',
    ].join('\r\n');
    return { body, contentType: `multipart/mixed;boundary=${boundary}` };
  }

  // ----------------------------------------------------------- transactions

  via(branch) {
    const t = this.o.transport;
    return `SIP/2.0/${t.transport.toUpperCase()} ${this.o.localIp}:${t.localPort};branch=${branch};rport`;
  }

  contact() {
    const t = this.o.transport;
    return `<sip:siprec-sim@${this.o.localIp}:${t.localPort}${t.transport === 'tcp' ? ';transport=tcp' : ''}>;+sip.src`;
  }

  fromUri() { return `<sip:siprec-sim@${this.o.localIp}>`; }

  dialogHeaders(method, seq, branch) {
    const to = `<sip:${this.o.target.user}@${this.o.target.host}>${this.toTag ? `;tag=${this.toTag}` : ''}`;
    return [
      ['Via', this.via(branch)],
      ['Max-Forwards', '70'],
      ['From', `${this.fromUri()};tag=${this.fromTag}`],
      ['To', to],
      ['Call-ID', this.callId],
      ['CSeq', `${seq} ${method}`],
    ];
  }

  /** Sends a request and resolves with the final response (or rejects on timeout). */
  request(method, { body = '', contentType, extra = [] } = {}) {
    const seq = ++this.cseq;
    const branch = sip.newBranch();
    const uri = method === 'INVITE' && !this.toTag ? this.requestUri : this.remoteTarget;
    const hdrs = [
      ...this.dialogHeaders(method, seq, branch),
      ...extra,
      ...(contentType ? [['Content-Type', contentType]] : []),
    ];
    const text = sip.build(`${method} ${uri} SIP/2.0`, hdrs, body);
    return new Promise((resolve, reject) => {
      const tx = { method, seq, uri, branch, text, resolve, reject, provisional: false };
      this.tx.set(branch, tx);
      const send = () => this.o.transport.send(text);
      send();
      if (this.o.transport.transport === 'udp') {
        let interval = T1;
        const retrans = () => {
          if (!this.tx.has(branch) || (method === 'INVITE' && tx.provisional)) return;
          send();
          interval = method === 'INVITE' ? interval * 2 : Math.min(interval * 2, T2);
          tx.retransTimer = setTimeout(retrans, interval);
        };
        tx.retransTimer = setTimeout(retrans, interval);
      }
      tx.timeout = setTimeout(() => {
        this.tx.delete(branch);
        clearTimeout(tx.retransTimer);
        reject(new Error(`${method} timed out (no final response in ${TX_TIMEOUT / 1000}s)`));
      }, TX_TIMEOUT);
    });
  }

  sendAck(tx, res) {
    const ok = res.status < 300;
    const branch = ok ? sip.newBranch() : tx.branch;
    const hdrs = this.dialogHeaders('ACK', tx.seq, branch);
    if (!ok) hdrs[3] = ['To', sip.header(res, 'to')];
    let ackBody = '';
    if (ok && this.delayedPending) { // delayed offer: the recorder offered in its 200 OK, we answer in the ACK
      this.delayedPending = false;
      ackBody = this.buildSdp();
      hdrs.push(['Content-Type', 'application/sdp']);
    }
    const text = sip.build(`ACK ${ok ? this.remoteTarget : tx.uri} SIP/2.0`, hdrs, ackBody);
    if (ok) this.lastAck = { seq: tx.seq, text };
    this.o.transport.send(text);
  }

  /** Entry point for every message the dispatcher routes to this Call-ID. */
  handleMessage(msg) {
    if (!msg.isRequest) return this.handleResponse(msg);
    return this.handleRequest(msg);
  }

  handleResponse(res) {
    const tx = this.tx.get(sip.branchOf(sip.headers(res, 'via')[0]));
    const cseq = sip.cseqOf(res);
    if (!tx) {
      // retransmitted 2xx to an INVITE we already ACKed
      if (cseq && cseq.method === 'INVITE' && res.status < 300 && this.lastAck && this.lastAck.seq === cseq.seq) {
        this.o.transport.send(this.lastAck.text);
      }
      return;
    }
    if (res.status < 200) { tx.provisional = true; return; }
    this.tx.delete(tx.branch);
    clearTimeout(tx.retransTimer);
    clearTimeout(tx.timeout);
    if (tx.method === 'INVITE') {
      if (res.status < 300) {
        const toTag = sip.tagOf(sip.header(res, 'to'));
        if (toTag) this.toTag = toTag;
        const contact = sip.header(res, 'contact');
        if (contact) this.remoteTarget = sip.uriOf(contact);
      }
      this.sendAck(tx, res);
    }
    tx.resolve(res);
  }

  handleRequest(req) {
    const reply = (status, reason, opts = {}) => this.o.transport.send(
      sip.buildResponse(req, status, reason, { toTag: this.fromTag, ...opts }),
    );
    switch (req.method) {
      case 'ACK':
        return;
      case 'BYE':
        reply(200, 'OK');
        this.log('recorder sent BYE');
        this.summary.remoteBye = true;
        this.finish();
        return;
      case 'INVITE':
      case 'UPDATE': {
        // recorder-initiated refresh or standby takeover: accept, follow any new media address
        if (req.body) this.applyAnswer(req);
        this.log(`recorder sent ${req.method} — answering 200`);
        const sdp = this.buildSdp();
        reply(200, 'OK', { extra: [['Contact', this.contact()], ['Content-Type', 'application/sdp']], body: sdp });
        return;
      }
      default:
        reply(200, 'OK');
    }
  }

  /** Reads the recorder's SDP (single-part or multipart) and points each stream at it. */
  applyAnswer(msg) {
    const ct = sip.header(msg, 'content-type') || '';
    const parts = sip.parseMultipart(ct, msg.body);
    const sdpPart = parts.find((p) => p.type.toLowerCase() === 'application/sdp');
    if (!sdpPart) throw new Error('recorder answer has no SDP');
    const sdp = transform.parse(sdpPart.content);
    const sessionIp = sdp.connection && sdp.connection.ip;
    const audio = sdp.media.filter((m) => m.type === 'audio');
    this.streams.forEach((s, i) => {
      const m = audio.find((x) => String(x.label) === s.label) || audio[i];
      if (!m || !m.port) { s.remote = null; return; }
      s.remote = { ip: (m.connection && m.connection.ip) || sessionIp, port: m.port };
      if (s.state === 'sending' || s.state === 'held') { s.remoteIp = s.remote.ip; s.remotePort = s.remote.port; }
    });
  }

  inviteHeaders() {
    return [
      ['Contact', this.contact()],
      ['Require', 'siprec'],
      ['Supported', 'timer'],
      ['Allow', 'INVITE, ACK, BYE, CANCEL, OPTIONS, UPDATE, INFO'],
      ['Accept', 'application/sdp, application/rs-metadata+xml'],
      ['User-Agent', 'siprec-sim'],
    ];
  }

  // ------------------------------------------------------------------ flow

  async run() {
    this.startedAt = Date.now();
    this.done = new Promise((resolve) => { this.resolveDone = resolve; });
    try {
      await Promise.all(this.streams.map((s) => s.bind()));
      const { body, contentType } = this.buildBody();
      const extra = this.inviteHeaders();
      if (this.o.refreshMs) extra.push(['Session-Expires', `${Math.round((this.o.refreshMs * 2) / 1000)};refresher=uac`]);
      const res = await this.request('INVITE', { body, contentType, extra });
      if (res.status >= 300) throw new Error(`INVITE rejected: ${res.status} ${res.reason}`);
      this.applyAnswer(res);
      const now = this.o.scheduler.now();
      for (const s of this.streams) {
        if (!s.remote) { this.log(`stream ${s.label} rejected by recorder (port 0) — not sending`); continue; }
        s.start(s.remote.ip, s.remote.port, now);
        this.o.scheduler.add(s);
      }
      this.log(`answered ${res.status}; RTP → ${this.streams.map((s) => (s.remote ? `${s.label}:${s.remote.ip}:${s.remote.port}` : `${s.label}:none`)).join(' ')}`);
      this.schedule();
    } catch (err) {
      this.summary.error = err.message;
      this.log(`FAILED: ${err.message}`);
      this.finish();
    }
    return this.done;
  }

  schedule() {
    const o = this.o;
    const at = (ms, fn) => this.timers.push(setTimeout(() => { if (!this.ended) fn(); }, ms));
    if (o.holdAtMs) {
      at(o.holdAtMs, () => this.reinvite('inactive'));
      at(o.holdAtMs + (o.holdForMs || 5000), () => this.reinvite('sendonly'));
    }
    if (o.refreshMs) {
      const t = setInterval(() => { if (!this.ended) this.reinvite(this.direction, true); }, o.refreshMs);
      this.timers.push(t);
    }
    if (o.durationMs) at(o.durationMs, () => this.stop());
  }

  async reinvite(direction, isRefresh = false) {
    // never overlap INVITE transactions; a skipped refresh is harmless, a skipped hold/resume is not
    if (this.reinviting) {
      if (!isRefresh) this.timers.push(setTimeout(() => { if (!this.ended) this.reinvite(direction); }, 200));
      return;
    }
    this.reinviting = true;
    const prev = this.direction;
    this.direction = direction;
    const now = this.o.scheduler.now();
    if (direction === 'inactive') this.streams.forEach((s) => s.hold(now));
    try {
      const { body, contentType } = this.buildBody();
      const res = await this.request('INVITE', { body, contentType, extra: [['Contact', this.contact()]] });
      if (res.status >= 300) throw new Error(`${res.status} ${res.reason}`);
      this.applyAnswer(res);
      if (direction === 'sendonly' && prev === 'inactive') {
        const t = this.o.scheduler.now();
        this.streams.forEach((s) => s.resume(t));
      }
      if (isRefresh) this.summary.refreshes++;
      else if (direction === 'inactive') this.summary.holds++;
      this.log(isRefresh ? 'refresh re-INVITE OK' : `re-INVITE ${direction} OK`);
    } catch (err) {
      this.summary.error = `re-INVITE ${direction}: ${err.message}`;
      this.log(`re-INVITE ${direction} FAILED: ${err.message}`);
    } finally {
      this.reinviting = false;
    }
  }

  async stop() {
    if (this.ended || this.stopping) return this.done;
    this.stopping = true;
    this.streams.forEach((s) => s.stop());
    if (this.toTag) {
      try {
        const res = await this.request('BYE');
        if (res.status >= 300) this.summary.error = `BYE: ${res.status} ${res.reason}`;
      } catch (err) {
        this.summary.error = `BYE: ${err.message}`;
      }
    }
    this.finish();
    return this.done;
  }

  finish() {
    if (this.ended) return;
    this.ended = true;
    this.timers.forEach((t) => { clearTimeout(t); clearInterval(t); });
    for (const tx of this.tx.values()) { clearTimeout(tx.retransTimer); clearTimeout(tx.timeout); }
    this.tx.clear();
    for (const s of this.streams) { s.stop(); this.o.scheduler.remove(s); }
    this.summary.durationMs = Date.now() - this.startedAt;
    this.summary.streams = this.streams.map((s) => ({ label: s.label, ...s.stats }));
    this.emit('ended', this.summary);
    if (this.resolveDone) this.resolveDone(this.summary);
  }
}

/**
 * One leg of a Cisco CUCM Built-in-Bridge recording: CUCM places two calls per recorded call
 * (near end = the recorded phone's voice, far end = the other party), each a plain SIP call with one
 * sendonly stream and the call details as From-URI parameters (x-nearend/x-farend, x-refci, …).
 */
class CiscoLeg extends SiprecCall {
  /** @param {'near'|'far'} leg  @param {{refci, farRefci, cluster, nearAddr, nearDevice, farAddr, farDevice}} cisco */
  constructor(o, leg, cisco) {
    super(o);
    this.leg = leg;
    this.cisco = cisco;
    this.callId = `${sip.rand(10)}@cucm-sim`;
    this.summary.callId = this.callId;
    this.summary.leg = leg;
    this.streams = [this.streams[leg === 'near' ? 0 : 1]];
    this.delayedPending = !!o.delayedOffer;
  }

  log(line) { this.o.log(`[call ${this.o.index} ${this.leg}-end] ${line}`); }

  fromUri() {
    const c = this.cisco;
    const params = [`x-${this.leg}end`, `x-refci=${c.refci}`, `x-nearendclusterid=${c.cluster}`, `x-nearenddevice=${c.nearDevice}`,
      `x-nearendaddr=${c.nearAddr}`, `x-farendrefci=${c.farRefci}`, `x-farendclusterid=${c.cluster}`, `x-farenddevice=${c.farDevice}`,
      `x-farendaddr=${c.farAddr}`];
    return `<sip:${this.leg === 'near' ? c.nearAddr : c.farAddr}@cucm.lab;${params.join(';')}>`;
  }

  buildBody() {
    if (this.delayedPending && !this.toTag) return { body: '', contentType: undefined }; // delayed offer: INVITE without SDP
    return { body: this.buildSdp(), contentType: 'application/sdp' };
  }

  inviteHeaders() {
    const t = this.o.transport;
    return [
      ['Contact', `<sip:cucm@${this.o.localIp}:${t.localPort}${t.transport === 'tcp' ? ';transport=tcp' : ''}>`],
      ['Supported', 'timer'],
      ['Allow', 'INVITE, ACK, BYE, CANCEL, OPTIONS, UPDATE, INFO'],
      ['User-Agent', 'Cisco-CUCM-sim'],
    ];
  }
}

module.exports = { SiprecCall, CiscoLeg };
