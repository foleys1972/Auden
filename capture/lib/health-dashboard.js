'use strict';

const net = require('net');
const dgram = require('dgram');
const http = require('http');
const https = require('https');
const { URL } = require('url');

const { getDrachtioAppState } = require('./drachtio-connection-state');
const { getFfmpegPath } = require('./ffmpeg-path');

const LOG_MAX = 80;
let logBuf = [];

function appendLog(level, message) {
  logBuf.push({
    ts: new Date().toISOString(),
    level,
    message
  });
  if (logBuf.length > LOG_MAX) logBuf = logBuf.slice(-LOG_MAX);
}

function snapshotLog() {
  return logBuf.slice();
}

function envOr(key, def) {
  const v = process.env[key];
  return v != null && String(v).trim() !== '' ? String(v).trim() : def;
}

function probeTCP(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const socket = net.connect({ host, port, timeout: timeoutMs }, () => {
      const ms = Date.now() - t0;
      socket.destroy();
      resolve({ ok: true, latency_ms: ms, detail: 'tcp ok' });
    });
    socket.on('error', (err) => {
      resolve({ ok: false, latency_ms: Date.now() - t0, detail: String(err.message || err) });
    });
    socket.setTimeout(timeoutMs, () => {
      socket.destroy();
      resolve({ ok: false, latency_ms: Date.now() - t0, detail: 'timeout' });
    });
  });
}

function probeUDPWrite(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const sock = dgram.createSocket('udp4');
    let settled = false;
    const done = (ok, detail) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sock.close();
      } catch (e) {
        /* ignore */
      }
      resolve({ ok, latency_ms: Date.now() - t0, detail });
    };
    const timer = setTimeout(() => done(false, 'timeout'), timeoutMs);
    sock.on('error', (err) => done(false, String(err.message || err)));
    sock.connect(port, host, (err) => {
      if (err) return done(false, String(err.message || err));
      // Do not send a raw byte: rtpengine ng (22222) expects a proper cookie/message; garbage triggers
      // "Received invalid data on NG port (no cookie)" in logs. UDP connect is enough for reachability.
      done(true, 'udp connect ok');
    });
  });
}

function fetchJson(urlStr, timeoutMs) {
  return new Promise((resolve) => {
    let u;
    try {
      u = new URL(urlStr);
    } catch (e) {
      return resolve({ ok: false, error: 'bad url' });
    }
    const lib = u.protocol === 'https:' ? https : http;
    const t0 = Date.now();
    const req = lib.request(
      u,
      { method: 'GET', timeout: timeoutMs },
      (res) => {
        let body = '';
        res.on('data', (c) => {
          body += c;
        });
        res.on('end', () => {
          try {
            const j = JSON.parse(body);
            resolve({
              ok: true,
              latency_ms: Date.now() - t0,
              data: j
            });
          } catch (e) {
            resolve({ ok: false, latency_ms: Date.now() - t0, error: 'invalid json' });
          }
        });
      }
    );
    req.on('error', (err) => resolve({ ok: false, error: String(err.message || err) }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, error: 'timeout' });
    });
    req.end();
  });
}

async function probePostgres(pool) {
  const t0 = Date.now();
  try {
    await pool.query('SELECT 1 AS ok');
    return { ok: true, latency_ms: Date.now() - t0, detail: 'SELECT 1 ok' };
  } catch (e) {
    return { ok: false, latency_ms: Date.now() - t0, detail: String(e.message || e) };
  }
}

/**
 * @param {object} opts
 * @param {import('pino').Logger} opts.logger
 * @param {() => import('pg').Pool} opts.getPool
 * @param {object} opts.config - merged config (drachtio, rtpengine, admin)
 */
async function runHealthDashboard(opts) {
  const { logger, getPool, config } = opts;
  const drachtio = config.drachtio || {};
  const rtpe = config.rtpengine || {};
  const remote = rtpe.remote || {};
  const host = String(drachtio.host || '127.0.0.1').trim();
  const controlPort = Number(drachtio.port) || 9022;
  const sipPort = Number(envOr('SIPREC_DRACHTIO_SIP_PORT', '5065')) || 5065;
  const ngHost = String(remote.host || '127.0.0.1').trim();
  const ngPort = Number(remote.port) || 22222;

  const timeout = 2500;
  const services = [];

  services.push({
    id: 'siprec_node',
    label: 'SIPREC Node (this process)',
    status: 'up',
    detail: 'handler running',
    latency_ms: 0
  });

  let pg = { ok: false, latency_ms: 0, detail: 'Database not initialized' };
  try {
    const pool = getPool();
    pg = await probePostgres(pool);
  } catch (e) {
    pg = {
      ok: false,
      latency_ms: 0,
      detail: String(e && e.message ? e.message : e)
    };
  }
  services.push({
    id: 'postgres',
    label: 'PostgreSQL',
    status: pg.ok ? 'up' : 'down',
    detail: pg.detail,
    latency_ms: pg.latency_ms
  });

  const [d9022, d5065tcp, d5065udp, ngudp] = await Promise.all([
    probeTCP(host, controlPort, timeout),
    probeTCP(host, sipPort, timeout),
    probeUDPWrite(host, sipPort, timeout),
    probeUDPWrite(ngHost, ngPort, timeout)
  ]);

  services.push({
    id: 'drachtio_control',
    label: `Drachtio control (TCP ${controlPort})`,
    status: d9022.ok ? 'up' : 'down',
    detail: d9022.ok ? 'tcp ok (listener only; not Node app registration)' : d9022.detail,
    latency_ms: d9022.latency_ms
  });

  const ds = getDrachtioAppState();
  const appRowStatus =
    ds.status === 'up' ? 'up' : ds.status === 'down' ? 'down' : 'degraded';
  services.push({
    id: 'drachtio_app',
    label: 'Drachtio app (this Node)',
    status: appRowStatus,
    detail: ds.detail,
    latency_ms: null
  });

  services.push({
    id: 'drachtio_sip_tcp',
    label: `Drachtio SIP (TCP ${sipPort})`,
    status: d5065tcp.ok ? 'up' : 'down',
    detail: d5065tcp.detail,
    latency_ms: d5065tcp.latency_ms
  });
  services.push({
    id: 'drachtio_sip_udp',
    label: `Drachtio SIP (UDP ${sipPort})`,
    status: d5065udp.ok ? 'up' : 'down',
    detail: d5065udp.detail,
    latency_ms: d5065udp.latency_ms
  });
  services.push({
    id: 'rtpengine_ng',
    label: `rtpengine ng (UDP ${ngPort})`,
    status: ngudp.ok ? 'up' : 'down',
    detail: ngudp.detail,
    latency_ms: ngudp.latency_ms
  });

  let bridge = null;
  const bridgeUrl = envOr('SIPBRIDGE_DASHBOARD_URL', '');
  if (bridgeUrl) {
    const fr = await fetchJson(bridgeUrl, 12000);
    if (fr.ok && fr.data) {
      bridge = {
        ok: true,
        source: bridgeUrl,
        latency_ms: fr.latency_ms,
        payload: fr.data
      };
      appendLog('info', `Fetched SIP Bridge dashboard (${fr.latency_ms} ms)`);
    } else {
      bridge = {
        ok: false,
        source: bridgeUrl,
        error: fr.error || 'fetch failed'
      };
      appendLog('warn', `SIP Bridge dashboard fetch failed: ${bridge.error}`);
    }
  }

  const up = services.filter((s) => s.status === 'up').length;
  appendLog('info', `${up}/${services.length} local checks up`);

  return {
    service: 'siprec',
    checked_at: new Date().toISOString(),
    summary_up: up,
    summary_total: services.length,
    services,
    log: snapshotLog(),
    sip_port_probed: sipPort,
    tools: {
      ffmpeg_path: getFfmpegPath()
    },
    bridge,
    note:
      'Local probes use config drachtio/rtpengine hosts. SIP port defaults from SIPREC_DRACHTIO_SIP_PORT (5065). ' +
      'TCP on the control port only means the listener accepts connections; it does not prove the SIPREC Node process has registered with drachtio. ' +
      'Set SIPBRIDGE_DASHBOARD_URL to merge SIP Bridge stack health (e.g. http://127.0.0.1:8081/v1/dashboard/services).'
  };
}

module.exports = { runHealthDashboard, appendLog, snapshotLog };
