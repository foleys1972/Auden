'use strict';
/**
 * The settings app: a small web UI served on 127.0.0.1 and shown in an app window. Every API call needs the
 * random key generated at start (sent in a header), so other local programs and web pages cannot drive it.
 * The window pings every few seconds; when it has been closed for a while the app exits.
 */
const http = require('http');
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const { execFile } = require('child_process');
const store = require('./store');
const sys = require('./system');
const VERSION = require('./version');
// bundled into the .exe as text; read from disk when run from source
let PAGE;
try { PAGE = require('./ui.html'); } catch { PAGE = require('fs').readFileSync(path.join(__dirname, 'ui.html'), 'utf8'); }

const FIELDS = {
  // the console server (admin web UI, API, processing): its database, listen address and HTTPS certificate
  console: { host: 'ip', port: 'port', tlsCert: 'file', tlsKey: 'file', dbHost: 'host', dbPort: 'port', dbName: 'ident', dbUser: 'ident', dataDir: 'dir',
    ffmpegPath: 'file', extraConfig: 'file' },
  logger: { consoleUrl: 'url', advertiseIp: 'ip', sipIp: 'ip', rtpIp: 'ip', sipPort: 'port', tcp: 'bool', udp: 'bool', rtpPortMin: 'port', rtpPortMax: 'port', allowedSbcAddresses: 'list', maxSessions: 'int', rtpTimeoutSec: 'secs', maxCallSec: 'secs', spoolDir: 'dir',
    tlsPort: 'port', tlsCert: 'file', tlsKey: 'file', srtp: 'srtp' },
  router: { consoleUrl: 'url', advertiseIp: 'ip', sipIp: 'ip', sipPort: 'port', tlsPort: 'port', tlsCert: 'file', tlsKey: 'file', loggerTlsPort: 'port', tlsCa: 'file' },
  importer: { consoleUrl: 'url', spoolDir: 'dir', tmpDir: 'dir', maxParallel: 'int', ffmpegPath: 'file', ffprobePath: 'file' },
  transcriber: { consoleUrl: 'url', engine: 'ident', whisperPath: 'file', modelPath: 'file', language: 'ident', threads: 'int', maxParallel: 'int', workDir: 'dir' },
};
const REQUIRED = { console: ['dbHost', 'dbName', 'dbUser'], logger: ['consoleUrl', 'advertiseIp'], router: ['consoleUrl', 'advertiseIp'], importer: ['consoleUrl'], transcriber: ['consoleUrl', 'modelPath'] };

class Bad extends Error { constructor(m, status = 400) { super(m); this.status = status; } }

/** Validates and applies a settings change. Blank optional values are removed (the console's setting applies). */
function applyConfig(role, current, body) {
  const out = { ...current };
  for (const [k, type] of Object.entries(FIELDS[role])) {
    if (!(k in body)) continue;
    let v = body[k];
    if (v === '' || v === null || v === undefined || (Array.isArray(v) && !v.length)) { delete out[k]; continue; }
    if (type === 'url') { v = String(v).trim().replace(/\/+$/, ''); if (!/^https?:\/\/[^\s/]+/i.test(v)) throw new Bad('Console address must start with http:// or https://'); }
    if (type === 'ip') { v = String(v).trim(); if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(v) || v.split('.').some((o) => Number(o) > 255)) throw new Bad(`${k} must be an IPv4 address`); }
    if (type === 'port' || type === 'int') { v = Number(v); if (!Number.isInteger(v) || v < 1 || v > (type === 'port' ? 65535 : 100000)) throw new Bad(`${k} must be a whole number${type === 'port' ? ' 1-65535' : ''}`); }
    if (type === 'secs') { v = Number(v); if (!Number.isInteger(v) || v < 0 || v > 172800) throw new Bad(`${k} must be a whole number of seconds (0 = off)`); }
    if (type === 'host') { v = String(v).trim(); if (!/^[A-Za-z0-9.-]{1,253}$/.test(v)) throw new Bad(`${k} must be a host name or IP address`); }
    if (type === 'ident') { v = String(v).trim(); if (!/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(v)) throw new Bad(`${k}: letters, digits and _ only`); }
    if (type === 'bool') v = !!v;
    if (type === 'srtp') { v = String(v); if (!['allow', 'require'].includes(v)) throw new Bad('SRTP must be "allow" or "require"'); }
    if (type === 'list') { v = (Array.isArray(v) ? v : String(v).split(/[\s,]+/)).map((x) => String(x).trim()).filter(Boolean); if (v.some((x) => !/^(\d{1,3}\.){3}\d{1,3}(\/\d{1,2})?$/.test(x))) throw new Bad('Allowed SBC addresses must be IPv4 addresses or CIDR ranges'); }
    if (type === 'dir' || type === 'file') { v = String(v).trim(); if (!path.isAbsolute(v)) throw new Bad(`${k} must be a full path`); }
    out[k] = v;
  }
  if (role === 'console' && typeof body.dbPassword === 'string' && body.dbPassword !== '') out.dbPassword = body.dbPassword;
  if (out.tlsCert && !out.tlsKey && role === 'console') throw new Bad('HTTPS needs the certificate and the key');
  if (typeof body.token === 'string' && body.token.trim()) {
    const t = body.token.trim();
    if (!/^rec_\d+_[A-Za-z0-9_-]{20,}$/.test(t)) throw new Bad('That is not a node token (it starts with rec_)');
    out.token = t;
  }
  if (out.rtpPortMin && out.rtpPortMax && out.rtpPortMin >= out.rtpPortMax) throw new Bad('RTP port range: the first port must be below the last');
  if (out.tcp === false && out.udp === false) throw new Bad('Enable TCP, UDP or both');
  if (out.tlsPort && (!out.tlsCert || !out.tlsKey)) throw new Bad('SIP over TLS needs the certificate and key files (PEM)');
  if (out.tlsPort && out.tlsPort === (out.sipPort || 5060)) throw new Bad('The TLS port must differ from the SIP port');
  return out;
}

/** What the window shows for a node: settings without the token, service state, problems. */
async function view(n) {
  const { token, dbPassword, ...cfg } = n.config;
  const missing = REQUIRED[n.role].filter((k) => !n.config[k]);
  if (!token && n.role !== 'console') missing.push('token');
  if (n.role === 'console') cfg.dbPasswordSet = !!dbPassword;
  return { instance: n.instance, role: n.role, logLevel: n.logLevel || 'info', dir: n.dir, config: cfg, token: token ? { set: true, hint: token.slice(-4), id: (/^rec_(\d+)_/.exec(token) || [])[1] } : { set: false },
    missing, service: await sys.serviceState(n.instance),
    join: n.join ? { code: n.join.code, consoleUrl: n.join.consoleUrl, at: n.join.at } : null };
}

const localIps = () => Object.values(os.networkInterfaces()).flat().filter((a) => a && a.family === 'IPv4').map((a) => a.address);

async function consoleCall(baseUrl, method, p, { token, cookie, json } = {}) {
  const res = await fetch(`${baseUrl}${p}`, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(cookie ? { Cookie: cookie } : {}), ...(json ? { 'Content-Type': 'application/json' } : {}) },
    body: json ? JSON.stringify(json) : undefined, signal: AbortSignal.timeout(15000),
  }).catch((err) => { throw new Bad(`Cannot reach the console at ${baseUrl}: ${err.cause ? err.cause.code || err.cause.message : err.message}`, 502); });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { error: text.slice(0, 200) }; }
  if (!res.ok) throw new Bad((data && data.error) || `console answered ${res.status}`, res.status === 401 || res.status === 403 ? 400 : 502);
  return { data, cookie: (res.headers.get('set-cookie') || '').split(';')[0] };
}

/**
 * The console's address from what the admin typed: an IP address or host name (with or without a port), or a full
 * URL. Tries HTTPS, then HTTP on the console's usual port 3040, and checks that a SIPRec console answers.
 */
async function findConsole(input) {
  const raw = String(input || '').trim().replace(/\/+$/, '');
  if (!raw) throw new Bad('Enter the console’s IP address or host name');
  if (/^https?:\/\//i.test(raw)) {
    await consoleCall(raw, 'GET', '/api/join/hello');
    return raw;
  }
  if (!/^[A-Za-z0-9.-]+(:\d{1,5})?$/.test(raw)) throw new Bad('That is not an IP address or host name');
  const tries = /:\d{1,5}$/.test(raw) ? [`https://${raw}`, `http://${raw}`] : [`https://${raw}`, `http://${raw}:3040`, `http://${raw}`];
  for (const url of tries) {
    try {
      const res = await fetch(`${url}/api/join/hello`, { signal: AbortSignal.timeout(4000) });
      const d = await res.json().catch(() => null);
      if (res.ok && d && d.siprecConsole) return url;
    } catch { /* next */ }
  }
  throw new Bad(`No SIPRec console answers at ${raw} (tried ${tries.join(', ')})`, 502);
}

/** The console's PostgreSQL connection string from its settings (password URL-encoded). */
function consoleDbUrl(c) {
  const auth = `${encodeURIComponent(c.dbUser)}${c.dbPassword ? `:${encodeURIComponent(c.dbPassword)}` : ''}`;
  return `postgresql://${auth}@${c.dbHost}:${c.dbPort || 5432}/${c.dbName}`;
}

/** Console: can it reach its database, and which schema version is there. */
async function testDatabase(n) {
  const { Client } = require('pg');
  const c = new Client({ connectionString: consoleDbUrl(n.config), connectionTimeoutMillis: 8000 });
  try {
    await c.connect();
    const v = (await c.query('SHOW server_version')).rows[0].server_version;
    let applied = 0;
    try { applied = (await c.query('SELECT COUNT(*)::int AS n FROM console_migrations')).rows[0].n; } catch { /* a new, empty database */ }
    const ships = (() => { try { return fs.readdirSync(require('../server/paths').app('server', 'migrations')).filter((f) => f.endsWith('.sql')).length; } catch { return null; } })();
    const problems = [];
    if (ships != null && applied < ships) problems.push(`${ships - applied} database update(s) will be applied when the console starts.`);
    return { ok: true, database: true, problems, version: v, applied };
  } catch (err) {
    throw new Bad(`Cannot use the database at ${n.config.dbHost}:${n.config.dbPort || 5432}/${n.config.dbName}: ${err.message}`, 502);
  } finally { await c.end().catch(() => {}); }
}

/** Sends this node's join request to the console; the admin approves it there. */
async function askToJoin(n, consoleUrl) {
  const { data } = await consoleCall(consoleUrl, 'POST', '/api/join', { json: {
    role: n.role, name: n.instance, hostname: os.hostname(), advertiseIp: n.config.advertiseIp || undefined, localIps: localIps().filter((a) => a !== '127.0.0.1'), version: VERSION,
  } });
  store.saveMeta(n.instance, { join: { id: data.id, secret: data.secret, code: data.code, consoleUrl, at: new Date().toISOString() } });
}

function start({ open = true, port = 0 } = {}) {
  const key = crypto.randomBytes(24).toString('base64url');
  const elevated = sys.isElevated();
  let lastPing = Date.now();
  let pinged = false;

  const routes = {
    'GET /api/state': async () => ({ version: VERSION, elevated, host: os.hostname(), dataDir: store.dataDir(), exeDir: store.exeDir(), ips: localIps(),
      nodes: await Promise.all(store.list().map(view)) }),
    'POST /api/console/find': async (b) => ({ consoleUrl: await findConsole(b.address) }),
    'POST /api/nodes': async (b) => {
      // find the console first, so a wrong address does not leave a half-made node behind
      const consoleUrl = b.address ? await findConsole(b.address) : null;
      const n = store.create(String(b.instance || '').trim().toLowerCase(), b.role, { elevated });
      if (consoleUrl) {
        store.saveConfig(n.instance, applyConfig(n.role, n.config, { consoleUrl }));
        await askToJoin(store.get(n.instance), consoleUrl);
      }
      return view(store.get(n.instance));
    },
    'PUT /api/nodes/:i': async (b, i) => {
      const n = need(i);
      store.saveConfig(i, applyConfig(n.role, n.config, b.config || {}));
      if (b.logLevel && ['debug', 'info', 'warn', 'error'].includes(b.logLevel)) store.saveMeta(i, { logLevel: b.logLevel });
      return view(store.get(i));
    },
    'DELETE /api/nodes/:i': async (b, i) => {
      const n = need(i);
      if ((await sys.serviceState(i)).installed) throw new Bad('Uninstall its Windows service first');
      await sys.closeFirewall(n);
      store.remove(i);
      return { ok: true };
    },
    /** Checks the console address and token, and that the console registered this node with the same role. */
    'POST /api/nodes/:i/test': async (b, i) => {
      const n = need(i);
      if (n.role === 'console') return testDatabase(n);
      if (!n.config.consoleUrl || !n.config.token) throw new Bad('Set the console address and token first');
      const { data } = await consoleCall(n.config.consoleUrl, 'GET', '/api/ingest/config', { token: n.config.token });
      const problems = [];
      if (data.recorder.role !== n.role) problems.push(`The console registered this token as a ${data.recorder.role}, but this node is a ${n.role}.`);
      if (n.role === 'logger' && !data.recorder.groupId) problems.push('This logger is not in a recording group: routers will not send it calls. Set its group in the console (Integrations → Recorders).');
      return { ok: !problems.length, problems, recorder: data.recorder, settings: data.settings, allowedSources: data.allowedSources };
    },
    // ---- join a console: ask, an admin approves in the console, then the token is collected here (nothing to copy)
    'POST /api/nodes/:i/join': async (b, i) => {
      const n = need(i);
      const consoleUrl = await findConsole(b.address || n.config.consoleUrl);
      store.saveConfig(i, applyConfig(n.role, n.config, { consoleUrl }));
      await askToJoin(store.get(i), consoleUrl);
      return view(store.get(i));
    },
    /** Polled by the window while a join waits: collects the token once an admin has approved. */
    'GET /api/nodes/:i/join': async (b, i) => {
      const n = need(i);
      if (!n.join) return { status: 'none' };
      const res = await fetch(`${n.join.consoleUrl}/api/join/${n.join.id}`, { headers: { 'X-Join-Secret': n.join.secret }, signal: AbortSignal.timeout(10000) })
        .catch(() => null);
      if (!res) return { status: 'pending', code: n.join.code, unreachable: true };
      const d = await res.json().catch(() => ({}));
      if (res.status === 404) { store.saveMeta(i, { join: null }); return { status: 'gone', message: 'The console no longer knows this request. Ask to join again.' }; }
      if (!res.ok) return { status: 'pending', code: n.join.code, error: d.error };
      if (d.status === 'collected' && d.token) {
        store.saveConfig(i, applyConfig(n.role, n.config, { token: d.token }));
        store.saveMeta(i, { join: null });
        return { status: 'joined', recorder: d.recorder };
      }
      if (['rejected', 'cancelled'].includes(d.status) || d.expired) { store.saveMeta(i, { join: null }); return { status: d.status, message: d.reason || d.message }; }
      return { status: d.status, code: n.join.code };
    },
    'DELETE /api/nodes/:i/join': async (b, i) => {
      const n = need(i);
      if (n.join) await fetch(`${n.join.consoleUrl}/api/join/${n.join.id}`, { method: 'DELETE', headers: { 'X-Join-Secret': n.join.secret }, signal: AbortSignal.timeout(10000) }).catch(() => {});
      store.saveMeta(i, { join: null });
      return view(store.get(i));
    },
    'POST /api/nodes/:i/service/:action': async (b, i, action) => {
      const n = need(i);
      if (!elevated) throw new Bad('Run the app as administrator to manage Windows services');
      if (action === 'install') {
        const v = await view(n);
        if (v.missing.length) throw new Bad(`Finish the settings first: ${v.missing.join(', ')}`);
        await sys.installService(n);
        await sys.serviceAction(i, 'start');
      } else if (['start', 'stop', 'restart', 'uninstall'].includes(action)) await sys.serviceAction(i, action);
      else throw new Bad('unknown action');
      return view(store.get(i));
    },
    'GET /api/nodes/:i/logs': async (b, i) => ({ lines: sys.tailLog(need(i)) }),
    'GET /api/nodes/:i/firewall': async (b, i) => ({ rules: await sys.firewallRules(need(i)) }),
    'POST /api/nodes/:i/firewall': async (b, i) => {
      const n = need(i);
      if (!elevated) throw new Bad('Run the app as administrator to change the firewall');
      if (n.role === 'importer' || n.role === 'transcriber') throw new Bad('This server only connects out: it needs no inbound rules');
      if (n.role === 'console') {
        const remote = b.anyAddress ? [] : (Array.isArray(b.remote) ? b.remote : []);
        const r = await sys.openFirewall(n, { webPort: n.config.port || 3040, remote });
        return { ...r, remote, rules: await sys.firewallRules(n) };
      }
      // ports and the addresses allowed to call this node come from its settings and the console
      let console_ = null;
      if (n.config.consoleUrl && n.config.token) {
        try {
          console_ = (await consoleCall(n.config.consoleUrl, 'GET', '/api/ingest/config', { token: n.config.token })).data;
          if (n.role === 'router') {
            const p = (await consoleCall(n.config.consoleUrl, 'GET', '/api/ingest/placement', { token: n.config.token })).data;
            console_.allowedSources = [...new Set((p.sources || []).map((s) => s.match).filter(Boolean))];
          }
        } catch { /* fall back to local settings */ }
      }
      const cs = (console_ && console_.settings) || {};
      const remote = b.anyAddress ? [] : (n.config.allowedSbcAddresses && n.config.allowedSbcAddresses.length ? n.config.allowedSbcAddresses : (console_ && console_.allowedSources) || []);
      const r = await sys.openFirewall(n, {
        sipPort: n.config.sipPort || cs.sipPort || 5060,
        rtpMin: n.role === 'logger' ? n.config.rtpPortMin || cs.rtpPortMin : null, rtpMax: n.role === 'logger' ? n.config.rtpPortMax || cs.rtpPortMax : null,
        remote,
      });
      return { ...r, remote, rules: await sys.firewallRules(n) };
    },
    'DELETE /api/nodes/:i/firewall': async (b, i) => { await sys.closeFirewall(need(i)); return { ok: true }; },
    'POST /api/nodes/:i/defender': async (b, i) => {
      const n = need(i);
      if (!elevated) throw new Bad('Run the app as administrator to change Defender');
      const dir = n.role === 'console' ? (n.config.dataDir || path.join(n.dir, 'data'))
        : n.role === 'transcriber' ? (n.config.workDir || path.join(n.dir, 'work'))
          : (n.config.spoolDir || path.join(n.dir, 'spool'));
      await sys.defenderExclude(dir);
      return { ok: true, dir };
    },
    'POST /api/nodes/:i/open': async (b, i) => { execFile('explorer.exe', [need(i).dir], () => {}); return { ok: true }; },
    'POST /api/ping': async () => { lastPing = Date.now(); pinged = true; return { ok: true }; },
    'POST /api/quit': async () => { setTimeout(() => process.exit(0), 200); return { ok: true }; },
  };
  function need(i) { const n = store.get(i); if (!n) throw new Bad('No such node', 404); return n; }

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const send = (status, body, type = 'application/json') => {
      res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'" });
      res.end(type === 'application/json' ? JSON.stringify(body) : body);
    };
    if (req.method === 'GET' && u.pathname === '/') {
      if (u.searchParams.get('k') !== key) return send(403, 'Open the Auden app to change settings.', 'text/plain');
      return send(200, PAGE.replace('__KEY__', key), 'text/html; charset=utf-8');
    }
    if (req.headers['x-app-key'] !== key || (req.headers.host || '').split(':')[0] !== '127.0.0.1') return send(403, { error: 'forbidden' });
    let body = {};
    if (req.method !== 'GET') {
      let raw = '';
      for await (const c of req) { raw += c; if (raw.length > 1e6) return send(413, { error: 'too large' }); }
      try { body = raw ? JSON.parse(raw) : {}; } catch { return send(400, { error: 'bad JSON' }); }
    }
    const parts = u.pathname.split('/').filter(Boolean); // api, nodes, :i, x, y
    let key2 = `${req.method} ${u.pathname}`;
    const args = [];
    if (parts[1] === 'nodes' && parts[2]) {
      args.push(decodeURIComponent(parts[2]));
      key2 = `${req.method} /api/nodes/:i${parts[3] ? `/${parts[3]}` : ''}${parts[4] ? '/:action' : ''}`;
      if (parts[4]) args.push(parts[4]);
    }
    const fn = routes[key2];
    if (!fn) return send(404, { error: 'not found' });
    try { send(200, await fn(body, ...args)); } catch (err) { send(err.status || 500, { error: err.message }); }
  });

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      const url = `http://127.0.0.1:${server.address().port}/?k=${key}`;
      console.log(`Auden ${VERSION} — settings open in their own window.${elevated ? '' : ' (not running as administrator: services and firewall cannot be changed)'}`);
      console.log('Keep this window open while you work in the settings; it closes by itself when the settings window is closed.');
      if (open) sys.openWindow(url);
      else console.log(`Settings: ${url}`);
      // exit once the window has been closed (no ping for 20 s), or if it never opened (10 min)
      setInterval(() => {
        if ((pinged && Date.now() - lastPing > 20000) || (!pinged && Date.now() - lastPing > 600000)) process.exit(0);
      }, 5000).unref();
      resolve({ url, key, server });
    });
  });
}

module.exports = { start, applyConfig };
