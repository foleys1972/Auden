'use strict';
/**
 * IPTrade VRCOMMAND recorder (FID-REC-GEN-01).
 *
 * One TCP session per logged-in dealer board. Hello opens the station and reserves a UDP port
 * pair per channel; those ports are the defaults the turret uses if a later StartRecording fails.
 * StartRecording opens one call recording on a channel and returns the same ports. Mixed mode
 * records the inbound port only. A passive StartRecording (the backup recorder) keeps the context
 * and does not archive until StartBackupRecording, or until audio actually arrives.
 * A dropped TCP session clears that station, including its channel ids, and archives whatever was in progress.
 *
 * Drain is how this logger leaves service. A new control session is closed straight away, and a turret that is
 * only using this logger as a reserve is disconnected, so the turret fails over to the next logger in its list.
 * Calls already recording here finish here until "move calls" is set: that closes their sessions too, and each
 * recording says the logger was drained.
 *
 * A recording router may accept the turret and connect here. It sends one VRCROUTE frame first, naming the
 * turret and the router's own SIP address, and the reply ports in Hello are this logger's, so the audio
 * comes straight here. The turret's recording shows that router.
 */
const dgram = require('dgram');
const fs = require('fs');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { StreamWriter } = require('../../recorder/lib/stream-writer');
const { allowed } = require('../../common/addresses');
const protocol = require('./protocol');
const meta = require('./metadata');

const clip = (s, n) => (s == null ? null : String(s).slice(0, n));

function writeJson(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value));
  fs.renameSync(tmp, file);
}

class Engine extends EventEmitter {
  /**
   * @param {object} o
   * @param {{port:number, integrationId:number, allowed:string[], keepAliveMs:number, maxStations:number, maxCalls:number}[]} o.bindings
   * @param {string} o.advertiseIp  address returned to the turret
   * @param {string} [o.listenIp] @param {string} [o.rtpIp]
   * @param {number} o.rtpPortMin @param {number} o.rtpPortMax
   * @param {string} o.spoolDir
   * @param {boolean} [o.allowAny]  lab only
   * @param {object} o.log
   */
  constructor(o) {
    super();
    this.cfg = o;
    this.log = o.log;
    this.rtpMin = o.rtpPortMin;
    this.rtpMax = o.rtpPortMax;
    this.usedPorts = new Set();
    this.stations = new Map(); // STID -> station
    this.ports = new Map();    // udp port -> { rec, side: 'in'|'out' }
    this.servers = [];
    this._mode = 'active';
    /** When set, draining also closes sessions that are recording, so the turret continues them elsewhere. */
    this._move = false;
    this._routerPeers = new Set();
    this.kaSeq = 0;
    this.listening = '';
    this.endpoints = [];
  }

  get mode() { return this._mode; }

  set mode(v) {
    const next = v === 'draining' || v === 'maintenance' ? v : 'active';
    if (next === this._mode) return;
    const was = this._mode;
    this._mode = next;
    if (was === 'active' && next !== 'active') this.releaseStations();
  }

  get moveCalls() { return this._move; }

  set moveCalls(v) {
    const next = !!v;
    if (next === this._move) return;
    this._move = next;
    if (next && this._mode !== 'active') this.releaseStations();
  }

  /** Addresses of our recording routers. A connection from one of them may carry the turret's real address. */
  set routerPeers(list) {
    const next = new Set();
    for (const ip of list || []) {
      const a = String(ip).replace(/^::ffff:/, '');
      if (/^(\d{1,3}\.){3}\d{1,3}$/.test(a)) next.add(a);
    }
    this._routerPeers = next;
  }

  activeCalls() {
    let n = 0;
    for (const st of this.stations.values()) for (const rec of st.recordings.values()) if (rec.capturing && !rec.done) n++;
    return n;
  }

  /** In-progress recordings for the console live view. Passive contexts that have no audio are not calls yet. */
  liveCalls(limit = 1000) {
    const out = [];
    for (const st of this.stations.values()) {
      for (const rec of st.recordings.values()) {
        if (!rec.capturing || rec.done) continue;
        const stt = meta.state(st, rec);
        const who = meta.ends(st, rec);
        out.push({
          key: rec.key,
          kind: 'vrcommand',
          startTime: new Date(rec.startMs).toISOString(),
          localParty: who.local,
          remoteParty: who.remote,
          identities: meta.identities(stt).slice(0, 8),
          sourceIntegrationId: st.integrationId,
          streams: rec.mixed ? 1 : 2,
          routers: st.controlVia ? [st.controlVia] : [],
          callIds: rec.calls.map((c) => c.sipCallId).filter(Boolean).slice(0, 4),
        });
        if (out.length >= limit) return out;
      }
    }
    return out;
  }

  async start() {
    const listen = [];
    for (const b of this.cfg.bindings) {
      const server = net.createServer((socket) => this.onConnection(socket, b));
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(b.port, this.cfg.listenIp || '0.0.0.0', () => resolve());
      });
      this.servers.push(server);
      listen.push(`${this.cfg.advertiseIp}:${server.address().port}`);
      const ms = b.keepAliveMs > 0 ? Math.max(500, Number(b.keepAliveMs) || 0) : 0;
      b.keepAliveMs = ms;
      this.log.info({ port: b.port, integration: b.integrationId, keepAliveMs: ms }, 'VRCOMMAND control session listening');
    }
    this.listening = listen.map((a) => `vrc://${a}`).join(' ');
    this.endpoints = listen.slice();
  }

  /** Closes control sessions and archives calls that were still in progress. */
  async stop() {
    this._mode = 'draining';
    for (const s of this.servers) s.close();
    this.servers = [];
    const pending = [];
    for (const st of [...this.stations.values()]) pending.push(this.dropStation(st, 'recorder shutting down'));
    await Promise.all(pending);
  }

  allocPort() {
    for (let p = this.rtpMin; p <= this.rtpMax; p++) {
      if (!this.usedPorts.has(p)) { this.usedPorts.add(p); return p; }
    }
    return null;
  }

  bindUdp(port) {
    return new Promise((resolve, reject) => {
      const s = dgram.createSocket('udp4');
      const fail = (err) => { try { s.close(); } catch { /* not open */ } reject(err); };
      s.once('error', fail);
      s.bind({ address: this.cfg.rtpIp || '0.0.0.0', port }, () => {
        s.removeListener('error', fail);
        s.on('error', (err) => this.log.warn({ err: err.message, port }, 'RTP socket error'));
        s.on('message', (msg, rinfo) => this.onRtp(port, msg, rinfo));
        resolve(s);
      });
    });
  }

  /**
   * While this logger is draining or in maintenance, reserve sessions are closed so a failover cannot land here.
   * Sessions that are already recording stay until they end, unless move calls is set.
   */
  releaseStations() {
    for (const st of [...this.stations.values()]) {
      const capturing = [...st.recordings.values()].some((r) => r.capturing && !r.done);
      if (this._move || !capturing) {
        this.dropStation(st, 'logger drained', { close: true }).catch((err) => this.log.error({ err: err.message }, 'VRCOMMAND drain failed'));
      }
    }
  }

  /** Closes a control session once its reply, if any, has been written. */
  closeLink(link) {
    if (!link || link.dead) return;
    link.dead = true;
    if (link.ka) clearInterval(link.ka);
    try { link.socket.end(); } catch { try { link.socket.destroy(); } catch { /* already closed */ } }
  }

  onConnection(socket, binding) {
    const ip = String(socket.remoteAddress || '').replace(/^::ffff:/, '');
    if (this._mode !== 'active') {
      this.log.info({ ip, port: binding.port }, 'VRCOMMAND connection closed: this logger is not taking calls');
      socket.destroy();
      return;
    }
    const fromRouter = this._routerPeers.has(ip);
    if (!fromRouter && !allowed(ip, binding.allowed || [], this.cfg.allowAny === true)) {
      this.log.warn({ ip, port: binding.port }, 'VRCOMMAND connection refused: address is not on this integration');
      socket.destroy();
      return;
    }
    const link = { socket, binding, tcpIp: ip, ip, controlVia: null, pendingRoute: fromRouter, buffer: Buffer.alloc(0), station: null, dead: false, ka: null };
    socket.on('data', (chunk) => this.onData(link, chunk));
    socket.on('error', () => {});
    socket.on('close', () => this.onClose(link));
    if (!fromRouter) this.startKeepalive(link);
  }

  startKeepalive(link) {
    const ms = link.binding.keepAliveMs;
    if (!(ms > 0) || link.ka) return;
    link.ka = setInterval(() => {
      if (link.dead) return;
      this.kaSeq = (this.kaSeq + 1) % 1e9;
      this.send(link, protocol.build({ id: 'keepalive', transid: String(1000000000 + this.kaSeq) }));
    }, ms);
  }

  send(link, xml) {
    if (link.dead) return;
    try {
      link.socket.write(protocol.frame(xml));
    } catch (err) {
      this.log.warn({ err: err.message }, 'VRCOMMAND write failed — closing the control session');
      link.socket.destroy();
    }
  }

  reply(link, msg, o) {
    const name = `${(msg && msg.id) || 'command'}reply`;
    this.send(link, protocol.build({ id: name === 'commandreply' ? 'helloreply' : name, transid: (msg && msg.transid) || '', ...o }));
  }

  onData(link, chunk) {
    if (chunk.length) link.buffer = Buffer.concat([link.buffer, chunk]);
    if (link.pendingRoute) {
      const peek = protocol.take(link.buffer);
      if (peek.error) {
        this.log.warn({ err: peek.error, ip: link.tcpIp }, 'VRCOMMAND frame rejected');
        link.socket.destroy();
        return;
      }
      if (!peek.messages.length) return;
      const body = peek.messages[0].toString('utf8').trim();
      const route = /^VRCROUTE\s+(\d{1,3}(?:\.\d{1,3}){3})(?:\s+([A-Za-z0-9._-]+:\d{1,5}))?$/.exec(body);
      if (route) {
        if (!allowed(route[1], link.binding.allowed || [], this.cfg.allowAny === true)) {
          this.log.warn({ ip: route[1], via: link.tcpIp }, 'VRCOMMAND connection refused: turret is not on this integration');
          link.socket.destroy();
          return;
        }
        link.ip = route[1];
        link.controlVia = route[2] || null;
        link.pendingRoute = false;
        link.buffer = peek.rest;
        this.send(link, 'VRCROUTE OK');
        this.startKeepalive(link);
        this.log.info({ turret: link.ip, router: link.controlVia }, 'VRCOMMAND session accepted from a router');
      } else if (!allowed(link.tcpIp, link.binding.allowed || [], this.cfg.allowAny === true)) {
        link.socket.destroy();
        return;
      } else {
        link.pendingRoute = false;
        this.startKeepalive(link);
      }
    }
    const got = protocol.take(link.buffer);
    link.buffer = got.rest;
    if (got.error) {
      this.log.warn({ err: got.error, ip: link.ip }, 'VRCOMMAND frame rejected');
      link.socket.destroy();
      return;
    }
    for (const body of got.messages) this.dispatch(link, body);
  }

  async dispatch(link, body) {
    let msg;
    try {
      msg = await protocol.parse(body);
    } catch (err) {
      const sniff = body.toString('utf8');
      const id = ((/ID\s*=\s*["']([^"']+)["']/i.exec(sniff) || [])[1] || 'hello').toLowerCase();
      const transid = (/TRANSID\s*=\s*["']([^"']+)["']/i.exec(sniff) || [])[1] || '';
      this.reply(link, { id, transid }, { code: err.code || 'VRC!E0001', msg: 'Unable to parse input message content' });
      return;
    }
    try {
      await this.handle(link, msg);
    } catch (err) {
      this.log.error({ err: err.message, command: msg.id }, 'VRCOMMAND command failed');
      this.reply(link, msg, { code: 'VRC!E2001', msg: 'An unrecoverable error occurred while opening call recording context', recid: msg.src.recid });
    }
  }

  async handle(link, msg) {
    if (!msg.id || msg.transid === '') {
      this.reply(link, msg, { code: 'VRC!E0002', msg: 'Input message content does not match expected structure' });
      return;
    }
    if (msg.id === 'keepalive') {
      this.send(link, protocol.build({ id: 'keepalivereply', transid: msg.transid }));
      return;
    }
    if (msg.id === 'hello') { await this.hello(link, msg); return; }
    const st = link.station;
    if (!st) {
      const code = msg.id === 'bye' ? 'VRC!W1001' : 'VRC!E1001';
      const text = msg.id === 'bye' ? 'Station is not registered in the system' : 'Station is not registered in the system';
      this.reply(link, msg, { code, msg: text, src: msg.src.stid ? { stid: msg.src.stid, suid: msg.src.suid } : undefined, recid: msg.src.recid });
      return;
    }
    if (msg.src.stid !== st.stid || msg.src.suid !== st.suid) {
      this.reply(link, msg, { code: 'VRC!E0002', msg: 'Station does not match the open control session', recid: msg.src.recid });
      return;
    }
    if (msg.id === 'bye') { await this.bye(link, msg); return; }
    if (msg.id === 'startrecording') { await this.startRecording(link, msg); return; }
    if (msg.id === 'updaterecording') { this.updateRecording(link, msg); return; }
    if (msg.id === 'stoprecording') { await this.stopRecording(link, msg); return; }
    if (msg.id === 'addcalltorecording') { this.addCall(link, msg); return; }
    if (msg.id === 'removecallfromrecording') { this.removeCall(link, msg); return; }
    if (msg.id === 'tagrecording') { this.tag(link, msg); return; }
    if (msg.id === 'startbackuprecording') { this.backup(link, msg); return; }
    this.reply(link, msg, { code: 'VRC!E0002', msg: 'Input message content does not match expected structure' });
  }

  async hello(link, msg) {
    const stid = clip(msg.src.stid, 64);
    const suid = clip(msg.src.suid, 64);
    if (!stid || !suid) {
      this.reply(link, msg, { code: 'VRC!E0002', msg: 'Dealer board and user are required' });
      return;
    }
    if (link.station || this.stations.has(stid)) {
      this.reply(link, msg, { code: 'VRC!E1002', msg: 'Station id already registered in the system' });
      return;
    }
    if (this._mode !== 'active') {
      this.log.info({ ip: link.ip, stid }, 'VRCOMMAND hello closed: this logger is not taking calls');
      this.closeLink(link);
      return;
    }
    if (this.stations.size >= (link.binding.maxStations || 200)) {
      this.reply(link, msg, { code: 'VRC!E1001', msg: 'Maximum number of connected station exceeded' });
      return;
    }
    const mode = String(msg.mode || '').toUpperCase();
    if (mode !== 'MIXED' && mode !== 'SEPARATED') {
      this.reply(link, msg, { code: 'VRC!E0002', msg: 'MODE must be MIXED or SEPARATED' });
      return;
    }
    const ids = msg.channels.map((c) => Number(c.id)).sort((a, b) => a - b);
    const maxCalls = link.binding.maxCalls || 32;
    const contiguous = ids.length > 0 && ids.length <= maxCalls && ids.every((n, i) => Number.isInteger(n) && n === i);
    if (!contiguous) {
      this.reply(link, msg, { code: 'VRC!E0002', msg: 'Channels must be contiguous ids starting at 0' });
      return;
    }
    const opened = [];
    try {
      for (const c of msg.channels) {
        const inPort = this.allocPort();
        const outPort = this.allocPort();
        if (inPort == null || outPort == null) throw new Error('ports');
        const inSock = await this.bindUdp(inPort);
        const outSock = await this.bindUdp(outPort);
        opened.push({ id: String(Number(c.id)), devices: c.devices, inPort, outPort, inSock, outSock });
      }
    } catch (err) {
      for (const c of opened) this.freeChannel(c);
      this.reply(link, msg, { code: 'VRC!E0003', msg: 'An unrecoverable error occurred while opening station recording context' });
      this.log.warn({ err: err.message, stid }, 'VRCOMMAND hello could not reserve audio ports');
      return;
    }
    const station = {
      stid, suid, link, mode, integrationId: link.binding.integrationId, ip: link.ip,
      clientType: clip(msg.clientType, 64),
      controlVia: link.controlVia,
      channels: new Map(opened.map((c) => [c.id, c])),
      recordings: new Map(),
    };
    link.station = station;
    this.stations.set(stid, station);
    const ip = this.cfg.advertiseIp;
    this.reply(link, msg, {
      code: '0',
      msg: '',
      channels: opened.map((c) => ({ id: c.id, inIp: ip, inPort: c.inPort, outIp: ip, outPort: c.outPort })),
    });
    this.log.info({ stid, suid, channels: opened.length, mode, ip: link.ip }, 'VRCOMMAND station open');
  }

  freeChannel(c) {
    for (const sock of [c.inSock, c.outSock]) if (sock) { try { sock.close(); } catch { /* already closed */ } }
    for (const p of [c.inPort, c.outPort]) if (p != null) { this.usedPorts.delete(p); this.ports.delete(p); }
  }

  async bye(link, msg) {
    const st = link.station;
    await this.dropStation(st, 'stop');
    this.reply(link, msg, { code: '0', msg: '', src: { stid: st.stid, suid: st.suid } });
  }

  /** Ends every recording on a station and frees its ports. `reason` archives in-progress audio; a Bye passes null and uses each call's own ending. */
  async dropStation(st, reason, opts = {}) {
    if (!st || st.closed) return;
    st.closed = true;
    const link = st.link;
    if (link) {
      link.station = null;
      if (link.ka) clearInterval(link.ka);
    }
    this.stations.delete(st.stid);
    const jobs = [];
    for (const rec of st.recordings.values()) {
      if (rec.done) continue;
      rec.done = true;
      this.unmap(rec);
      if (rec.capturing) jobs.push(this.archive(st, rec, reason || rec.endReason || 'control session lost'));
      else jobs.push(this.discard(rec));
    }
    await Promise.all(jobs);
    for (const c of st.channels.values()) this.freeChannel(c);
    if (opts.close && link) this.closeLink(link);
    this.log.info({ stid: st.stid }, 'VRCOMMAND station closed');
  }

  /** Once nothing is recording, a drained logger drops the session so the turret cannot fail over onto it. */
  releaseIfIdle(st) {
    if (!st || st.closed || this._mode === 'active') return null;
    const capturing = [...st.recordings.values()].some((r) => r.capturing && !r.done);
    if (capturing) return null;
    return this.dropStation(st, 'logger drained', { close: true }).catch((err) => this.log.error({ err: err.message }, 'VRCOMMAND drain failed'));
  }

  onClose(link) {
    if (link.dead) return;
    link.dead = true;
    if (link.ka) clearInterval(link.ka);
    if (link.station) this.dropStation(link.station, 'control session lost').catch((err) => this.log.error({ err: err.message }, 'VRCOMMAND cleanup failed'));
  }

  channel(st, id) {
    return st.channels.get(String(Number(id)));
  }

  async startRecording(link, msg) {
    const st = link.station;
    const recid = clip(msg.src.recid, 256);
    const chan = this.channel(st, msg.src.chanid);
    if (!recid || !chan) {
      this.reply(link, msg, { code: 'VRC!E0002', msg: 'Record context and channel are required', recid });
      return;
    }
    if (st.recordings.has(recid)) {
      this.reply(link, msg, { code: 'VRC!E2001', msg: 'Record context already open', recid });
      return;
    }
    if ([...st.recordings.values()].some((r) => r.chanid === chan.id && !r.done)) {
      this.reply(link, msg, { code: 'VRC!E2002', msg: 'Maximum number of recorded calls for this station has been exceeded', recid });
      return;
    }
    if (this._mode !== 'active') {
      this.reply(link, msg, { code: 'VRC!E2001', msg: 'Recorder is not taking calls', recid });
      return;
    }
    const streamMode = String(msg.mode || st.mode || 'SEPARATED').toUpperCase();
    if (msg.mode && streamMode !== 'MIXED' && streamMode !== 'SEPARATED') {
      this.reply(link, msg, { code: 'VRC!E0002', msg: 'MODE must be MIXED or SEPARATED', recid });
      return;
    }
    const mixed = streamMode === 'MIXED';
    const rec = {
      recid, chanid: chan.id, mixed, passive: msg.passive, capturing: false, done: false,
      calls: [], history: [], tags: [], startMs: Date.now(),
      key: `vrc-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
      dir: null, writers: {}, endReason: null,
    };
    this.applyCalls(rec, msg.calls, 'START');
    st.recordings.set(recid, rec);
    this.ports.set(chan.inPort, { rec, side: 'in' });
    if (!mixed) this.ports.set(chan.outPort, { rec, side: 'out' });
    if (!msg.passive) this.beginCapture(rec);
    const ip = this.cfg.advertiseIp;
    this.reply(link, msg, {
      code: '0', msg: '', recid,
      rtp: { inIp: ip, inPort: chan.inPort, outIp: ip, outPort: chan.outPort },
    });
  }

  beginCapture(rec) {
    if (rec.capturing) return;
    rec.capturing = true;
    rec.passive = false;
    rec.startMs = Date.now();
    rec.dir = path.join(this.cfg.spoolDir, rec.key);
    fs.mkdirSync(rec.dir, { recursive: true });
    // the turret is the only one told these ports; latch whichever address sends the audio
    const common = { sessionStart: rec.startMs, asyncHash: true, rollMs: 0, log: (m) => this.log.warn(m) };
    if (rec.mixed) rec.writers.mixed = new StreamWriter({ ...common, file: path.join(rec.dir, 'stream-1.wav') });
    else {
      rec.writers.local = new StreamWriter({ ...common, file: path.join(rec.dir, 'stream-1.wav') });
      rec.writers.remote = new StreamWriter({ ...common, file: path.join(rec.dir, 'stream-2.wav') });
    }
  }

  onRtp(port, msg, rinfo) {
    const own = this.ports.get(port);
    if (!own || own.rec.done) return;
    if (!own.rec.capturing) {
      if (this._mode !== 'active') return;
      this.beginCapture(own.rec);
    }
    const writer = own.rec.mixed ? own.rec.writers.mixed : (own.side === 'out' ? own.rec.writers.local : own.rec.writers.remote);
    if (writer) writer.onPacket(msg, rinfo);
  }

  applyCalls(rec, calls, method) {
    const at = Date.now() - rec.startMs;
    for (const c of rec.calls) {
      if (!c.stopped && !calls.some((n) => n.sipCallId && n.sipCallId === c.sipCallId)) c.stopped = true;
    }
    for (const n of calls) {
      const have = rec.calls.find((c) => c.sipCallId && c.sipCallId === n.sipCallId);
      if (have) Object.assign(have, n, { stopped: false, atMs: have.atMs || at });
      else rec.calls.push({ ...n, atMs: at, stopped: false });
    }
    if (method !== 'START' || rec.history.length) {
      rec.history.push({ atMs: at, method, changes: [{ in: 'calls', field: '(list)', from: null, to: calls.map((c) => c.sipCallId || '?').join(', ') || '(none)' }] });
    }
  }

  recording(st, recid) {
    if (!recid) return null;
    const rec = st.recordings.get(recid);
    return rec && !rec.done ? rec : null;
  }

  updateRecording(link, msg) {
    const rec = this.recording(link.station, msg.src.recid);
    if (!rec) {
      this.reply(link, msg, { code: 'VRC!E2003', msg: 'No call recording context opened for the specified station and call', recid: msg.src.recid });
      return;
    }
    this.applyCalls(rec, msg.calls, 'UPDATE');
    this.reply(link, msg, { code: '0', msg: '', recid: rec.recid });
  }

  addCall(link, msg) {
    const rec = this.recording(link.station, msg.src.recid);
    if (!rec) {
      this.reply(link, msg, { code: 'VRC!E2003', msg: 'No call recording context opened for the specified station and call', recid: msg.src.recid });
      return;
    }
    if (!rec.mixed) {
      this.reply(link, msg, { code: 'VRC!E0002', msg: 'AddCallToRecording is only used in mixed mode', recid: rec.recid });
      return;
    }
    this.applyCalls(rec, [...rec.calls.filter((c) => !c.stopped), ...msg.calls], 'ADD');
    this.reply(link, msg, { code: '0', msg: '', recid: rec.recid });
  }

  removeCall(link, msg) {
    const rec = this.recording(link.station, msg.src.recid);
    if (!rec) {
      this.reply(link, msg, { code: 'VRC!E2003', msg: 'No call recording context opened for the specified station and call', recid: msg.src.recid });
      return;
    }
    if (!rec.mixed) {
      this.reply(link, msg, { code: 'VRC!E0002', msg: 'RemoveCallFromRecording is only used in mixed mode', recid: rec.recid });
      return;
    }
    const id = msg.calls[0] && msg.calls[0].sipCallId;
    const have = rec.calls.find((c) => !c.stopped && c.sipCallId === id);
    if (!have) {
      this.reply(link, msg, { code: 'VRC!E2003', msg: 'No call recording context opened for the specified station and call', recid: rec.recid });
      return;
    }
    have.stopped = true;
    rec.history.push({ atMs: Date.now() - rec.startMs, method: 'REMOVE', changes: [{ in: `call ${id}`, field: '(call)', from: 'open', to: 'removed' }] });
    this.reply(link, msg, { code: '0', msg: '', recid: rec.recid });
  }

  tag(link, msg) {
    const rec = this.recording(link.station, msg.src.recid);
    if (!rec) {
      this.reply(link, msg, { code: 'VRC!E2003', msg: 'No call recording context opened for the specified station and call', recid: msg.src.recid });
      return;
    }
    if (msg.tag) rec.tags.push({ name: clip(msg.tag.name, 64), type: clip(msg.tag.type, 16), value: clip(msg.tag.value, 256), atMs: Date.now() - rec.startMs });
    this.reply(link, msg, { code: '0', msg: '', recid: rec.recid });
  }

  backup(link, msg) {
    const rec = this.recording(link.station, msg.src.recid);
    if (!rec) {
      this.reply(link, msg, { code: 'VRC!E2003', msg: 'No call recording context opened for the specified station and call', recid: msg.src.recid });
      return;
    }
    if (this._mode !== 'active') {
      this.reply(link, msg, { code: 'VRC!E2001', msg: 'Recorder is not taking calls', recid: rec.recid });
      this.releaseIfIdle(link.station);
      return;
    }
    this.beginCapture(rec);
    this.reply(link, msg, { code: '0', msg: '', recid: rec.recid });
    this.log.info({ recid: rec.recid, stid: link.station.stid }, 'VRCOMMAND backup recorder is now taking the audio');
  }

  async stopRecording(link, msg) {
    const st = link.station;
    const rec = this.recording(st, msg.src.recid);
    if (!rec) {
      this.reply(link, msg, { code: 'VRC!E2003', msg: 'No call recording context opened for the specified station and call', recid: msg.src.recid });
      return;
    }
    rec.done = true;
    rec.endReason = meta.stopReason(msg.reason);
    this.unmap(rec);
    st.recordings.delete(rec.recid);
    if (rec.capturing) await this.archive(st, rec, rec.endReason);
    else await this.discard(rec);
    this.reply(link, msg, { code: '0', msg: '', recid: rec.recid });
    await this.releaseIfIdle(st);
  }

  unmap(rec) {
    for (const [port, own] of this.ports) if (own.rec === rec) this.ports.delete(port);
  }

  async discard(rec) {
    for (const w of Object.values(rec.writers)) { try { w.close(); } catch { /* already closed */ } }
    if (rec.dir) fs.rmSync(rec.dir, { recursive: true, force: true });
  }

  async archive(st, rec, reason) {
    const end = Date.now();
    const writers = Object.entries(rec.writers);
    const results = [];
    for (const [role, w] of writers) {
      const r = await w.finalize(null);
      results.push({ role, r });
    }
    const streams = results.flatMap(({ role, r }) => {
      const parts = (r.parts && r.parts.length) ? r.parts : (r.file ? [r] : []);
      return parts.filter((p) => p.file && p.sha256).map((p) => ({
        label: role === 'remote' ? '2' : '1',
        role: role === 'local' ? 'local' : role === 'remote' ? 'remote' : 'mixed',
        file: path.basename(p.file),
        sha256: p.sha256,
        bytes: p.bytes,
        durationMs: p.durationMs,
        stats: p === parts[0] ? r.stats : undefined,
        codec: (r.stats && r.stats.codec) || null,
        rtpSource: null,
      }));
    });
    let endReason = reason || 'stop';
    if (endReason === 'stop' && rec.calls.length > 0 && rec.calls.every((c) => c.ctiOnly)) endReason = 'cti only — the turret sent the call record and no voice';
    const stt = meta.state(st, rec);
    const who = meta.ends(st, rec);
    const session = {
      startTime: new Date(rec.startMs).toISOString(),
      endTime: new Date(end).toISOString(),
      endReason,
      heldMs: 0,
      sipCallId: (rec.calls.find((c) => c.sipCallId) || {}).sipCallId || null,
      callRef: rec.recid,
      direction: meta.direction(stt) || 'unknown',
      localParty: who.local,
      remoteParty: who.remote,
      identities: meta.identities(stt),
      sourceIntegrationId: st.integrationId,
      source: 'bt-vrcommand',
      sbc: st.ip,
      ...(st.controlVia ? { signalling: { via: st.controlVia } } : {}),
      siprec: {
        protocol: 'vrcommand',
        mode: rec.mixed ? 'mixed' : 'separated',
        clientType: st.clientType,
        controlVia: st.controlVia || null,
        ext: stt,
        tags: rec.tags,
      },
      streams,
    };
    if (!streams.length) {
      await this.discard(rec);
      this.log.warn({ recid: rec.recid }, 'VRCOMMAND recording had no audio file to archive');
      return;
    }
    writeJson(path.join(rec.dir, 'session.json'), session);
    this.emit('archived', session);
    this.log.info({ recid: rec.recid, key: rec.key, streams: streams.length, reason: endReason }, 'VRCOMMAND recording ready to upload');
  }
}

module.exports = { Engine };
