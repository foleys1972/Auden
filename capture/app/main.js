'use strict';
/**
 * Auden — one program for every Auden Capture server role (console, logger, router, import server).
 * Transcription is done by Auden Oversight, which joins the console itself; the whisper.cpp role is retired.
 *
 *   siprec-node.exe                      settings app (asks for administrator rights; opens its own window)
 *   siprec-node.exe run --instance NAME  runs that node in this console (the Windows service runs it this way)
 *   siprec-node.exe --version
 * Options: --data <folder> (default %ProgramData%\SIPRec), --no-window, --no-elevate (lab use).
 *
 * Settings live in %ProgramData%\SIPRec\nodes\<NAME>\; nothing needs editing by hand.
 */
const path = require('path');
const store = require('./store');
const VERSION = require('./version');

const has = (f) => process.argv.includes(`--${f}`);
const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : undefined; };

function runNode(instance) {
  const n = store.get(instance);
  if (!n) { console.error(`No node called "${instance}" in ${store.nodesDir()}`); process.exit(2); }
  process.env.LOG_LEVEL = process.env.LOG_LEVEL || n.logLevel || 'info';
  // the role programs read --config from argv, exactly as when run from source
  process.argv = [process.argv[0], `${n.role}`, '--config', path.join(n.dir, 'config.json')];
  if (process.env.SIPREC_SERVICE) {
    // the Windows service closes our stdin to ask for a clean stop (Windows has no SIGTERM)
    process.stdin.on('end', () => process.emit('SIGINT', 'SIGINT'));
    process.stdin.on('error', () => process.emit('SIGINT', 'SIGINT'));
    process.stdin.resume();
  }
  if (n.role === 'console') { runConsole(n); return; }
  if (n.role === 'logger') require('../recorder/index.js');
  else if (n.role === 'router') require('../router/index.js');
  else if (n.role === 'importer') require('../importer/index.js');
  else if (n.role === 'transcriber') { console.error('The Auden Transcription role is retired: transcription is done by Auden Oversight. Remove this node in the app.'); process.exit(2); }
  else { console.error(`unknown role ${n.role}`); process.exit(2); }
}

/**
 * The console reads its settings as config/local.json does. The app writes that file from the node's settings
 * (plus an optional extra JSON file, e.g. archive stores), into the node's folder (Administrators and SYSTEM only).
 */
function runConsole(n) {
  const fs = require('fs');
  const c = n.config;
  const auth = `${encodeURIComponent(c.dbUser)}${c.dbPassword ? `:${encodeURIComponent(c.dbPassword)}` : ''}`;
  let cfg = {
    postgres: { connectionString: `postgresql://${auth}@${c.dbHost}:${c.dbPort || 5432}/${c.dbName}` },
    console: { host: c.host || '0.0.0.0', port: c.port || 3040, ...(c.tlsCert ? { tlsCert: c.tlsCert, tlsKey: c.tlsKey } : {}), ...(c.ffmpegPath ? { ffmpegPath: c.ffmpegPath } : {}) },
  };
  if (c.extraConfig) {
    const extra = JSON.parse(fs.readFileSync(c.extraConfig, 'utf8').replace(/^\uFEFF/, ''));
    cfg = { ...extra, ...cfg, console: { ...(extra.console || {}), ...cfg.console } };
  }
  const file = path.join(n.dir, 'console-config.json');
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2));
  process.env.SIPREC_CONSOLE_CONFIG = file;
  process.env.SIPREC_CONSOLE_HOME = n.dir;
  process.env.CONSOLE_DATA_DIR = c.dataDir || path.join(n.dir, 'data');
  require('../server/index.js');
}

async function main() {
  const cmd = process.argv.slice(2).find((a) => !a.startsWith('--') && process.argv[process.argv.indexOf(a) - 1] !== '--data' && process.argv[process.argv.indexOf(a) - 1] !== '--instance');
  if (has('version')) { console.log(VERSION); return; }
  if (cmd === 'run') {
    const instance = arg('instance');
    if (!instance) { console.error('run needs --instance NAME'); process.exit(2); }
    runNode(instance);
    return;
  }
  if (cmd && cmd !== 'settings') { console.error(`unknown command "${cmd}" (try: run --instance NAME, --version)`); process.exit(2); }
  const sys = require('./system');
  if (!sys.isElevated() && !has('no-elevate') && !has('elevated')) {
    console.log('Asking for administrator rights (needed to install services and set the firewall)…');
    try { sys.relaunchElevated(); return; } catch { console.log('Not elevated: continuing; services and firewall cannot be changed.'); }
  }
  await require('./ui').start({ open: !has('no-window'), port: Number(arg('port')) || 0 });
}

main().catch((err) => { console.error(err.message); process.exit(1); });
