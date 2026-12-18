'use strict';
/**
 * IPTrade control sessions arrive at a recording router (vrc://router:port). The router picks a logger
 * that is in service in its own site and forwards the session there. The logger's reply names its own
 * audio ports, so the turret sends RTP straight to that logger. The first frame on the logger link
 * tells the logger the turret's address and this router's SIP address.
 *
 * When this router is drained, or the logger closes the session, the turret's session is closed too.
 * The turret then uses the next recorder in its list, which is the router in the other data centre.
 */
const net = require('net');
const protocol = require('../../vrc/lib/protocol');

const portOf = (address) => {
  const m = /:(\d{1,5})$/.exec(String(address || ''));
  return m ? Number(m[1]) : 0;
};
const hostOf = (address) => String(address || '').replace(/:\d{1,5}$/, '');

class VrcProxy {
  /**
   * @param {object} o
   * @param {string} o.listenIp
   * @param {string} o.advertiseIp
   * @param {number} o.sipPort  this router's SIP port, recorded on the call so the console can name it
   * @param {object} o.log
   */
  constructor(o) {
    this.listenIp = o.listenIp || '0.0.0.0';
    this.advertiseIp = o.advertiseIp;
    this.sipPort = o.sipPort;
    this.log = o.log;
    this.servers = new Map();
    this.sessions = new Set();
    this.placed = new Map();
    this.view = null;
    this.orgUnitId = null;
    this._mode = 'active';
    this.listening = '';
  }

  get mode() { return this._mode; }

  set mode(v) {
    const next = v === 'active' ? 'active' : (v || 'draining');
    if (next === this._mode) return;
    this._mode = next;
    if (next !== 'active') this.closeAll();
  }

  /** @param {object} view placement view, including orgUnitId for this router */
  async setView(view) {
    this.view = view;
    this.orgUnitId = view && view.orgUnitId != null ? view.orgUnitId : null;
    await this.sync();
  }

  loggers() {
    const out = [];
    for (const g of (this.view && this.view.groups) || []) {
      for (const l of g.vrcLoggers || []) if (l && l.address) out.push(l);
    }
    return out;
  }

  /** Loggers that may take a new session on this turret-facing port, least loaded first. */
  candidates(acceptPort) {
    const all = this.loggers().filter((l) => Number(l.acceptPort || portOf(l.address)) === acceptPort);
    const site = this.orgUnitId == null ? [] : all.filter((l) => String(l.orgUnitId) === String(this.orgUnitId));
    const pool = site.length ? site : all;
    return pool
      .filter((l) => l.mode === 'active' && l.online !== false && this.load(l) < (Number(l.maxSessions) || Infinity))
      .sort((a, b) => this.load(a) - this.load(b) || Number(a.id) - Number(b.id));
  }

  load(l) {
    return (Number(l.activeCalls) || 0) + (this.placed.get(l.id) || 0);
  }

  async sync() {
    const ports = new Set(this.loggers().map((l) => Number(l.acceptPort || portOf(l.address))).filter((p) => p > 0 && p < 65536));
    for (const port of ports) if (!this.servers.has(port)) await this.listen(port);
    for (const [port, server] of [...this.servers]) {
      if (ports.has(port)) continue;
      server.close();
      this.servers.delete(port);
    }
    this.listening = [...this.servers.keys()].sort((a, b) => a - b).map((p) => `vrc://${this.advertiseIp}:${p}`).join(' ');
  }

  listen(port) {
    return new Promise((resolve) => {
      const server = net.createServer((socket) => this.onTurret(socket, port));
      server.once('error', (err) => {
        this.log.warn({ err: err.message, port }, 'IPTrade control port is not available on this router');
        resolve();
      });
      server.listen(port, this.listenIp, () => {
        this.servers.set(port, server);
        this.log.info({ port, at: `${this.advertiseIp}:${port}` }, 'IPTrade control session listening');
        resolve();
      });
    });
  }

  onTurret(socket, acceptPort) {
    socket.setNoDelay(true);
    const ip = String(socket.remoteAddress || '').replace(/^::ffff:/, '');
    if (this._mode !== 'active') {
      socket.destroy();
      return;
    }
    socket.pause();
    this.place(socket, ip, acceptPort).catch((err) => {
      this.log.warn({ err: err.message, ip }, 'IPTrade session was not placed');
      socket.destroy();
    });
  }

  async place(turret, turretIp, acceptPort) {
    const tried = new Set();
    let loggerSock = null;
    let chosen = null;
    while (!loggerSock) {
      if (turret.destroyed) return;
      chosen = this.candidates(acceptPort).find((l) => !tried.has(l.id));
      if (!chosen) {
        this.log.warn({ ip: turretIp, port: acceptPort }, 'no logger is taking IPTrade sessions');
        turret.destroy();
        return;
      }
      tried.add(chosen.id);
      try {
        loggerSock = await this.handshake(chosen, turretIp);
      } catch (err) {
        this.log.warn({ err: err.message, logger: chosen.name || chosen.address }, 'IPTrade logger did not take the session');
        loggerSock = null;
      }
    }
    if (turret.destroyed) { loggerSock.destroy(); return; }
    this.placed.set(chosen.id, (this.placed.get(chosen.id) || 0) + 1);
    const session = { turret, logger: loggerSock, loggerId: chosen.id, closed: false };
    this.sessions.add(session);
    const done = () => {
      if (session.closed) return;
      session.closed = true;
      this.sessions.delete(session);
      this.placed.set(chosen.id, Math.max(0, (this.placed.get(chosen.id) || 1) - 1));
      turret.destroy();
      loggerSock.destroy();
    };
    turret.on('error', () => {});
    loggerSock.on('error', () => {});
    turret.on('close', done);
    loggerSock.on('close', done);
    turret.pipe(loggerSock);
    loggerSock.pipe(turret);
    turret.resume();
    this.log.info({ turret: turretIp, logger: chosen.address }, 'IPTrade control session placed');
  }

  handshake(logger, turretIp) {
    const host = hostOf(logger.address);
    const port = portOf(logger.address);
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host, port });
      socket.setNoDelay(true);
      let buf = Buffer.alloc(0);
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        reject(err instanceof Error ? err : new Error(err));
      };
      const timer = setTimeout(() => fail(new Error('logger did not answer')), 2000);
      socket.once('error', fail);
      socket.once('connect', () => {
        socket.write(protocol.frame(`VRCROUTE ${turretIp} ${this.advertiseIp}:${this.sipPort}`));
      });
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        const got = protocol.take(buf);
        if (got.error) return fail(new Error(got.error));
        if (!got.messages.length) { buf = got.rest; return; }
        const body = got.messages[0].toString('utf8').trim();
        socket.removeAllListeners('data');
        socket.removeAllListeners('error');
        if (body !== 'VRCROUTE OK') return fail(new Error('logger refused the session'));
        settled = true;
        clearTimeout(timer);
        if (got.rest.length) socket.unshift(got.rest);
        resolve(socket);
      });
    });
  }

  closeAll() {
    for (const s of [...this.sessions]) {
      s.turret.destroy();
      s.logger.destroy();
    }
  }

  stop() {
    this.closeAll();
    for (const server of this.servers.values()) server.close();
    this.servers.clear();
  }
}

module.exports = { VrcProxy };
