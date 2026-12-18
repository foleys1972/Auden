'use strict';
const fs = require('fs');
const path = require('path');

/**
 * Where the console's own files are (config/default.json, server/migrations, server/models, web/dist):
 *  - run from source: the repository
 *  - inside the SIPRec Node app (one .exe): the "console" folder next to siprec-node.exe, laid out the same way
 *  - SIPREC_CONSOLE_ROOT overrides both.
 */
function appRoot() {
  if (process.env.SIPREC_CONSOLE_ROOT) return path.resolve(process.env.SIPREC_CONSOLE_ROOT);
  let packaged = false;
  try { packaged = require('node:sea').isSea(); } catch { /* older Node: not packaged */ }
  return packaged ? path.join(path.dirname(process.execPath), 'console') : path.join(__dirname, '..');
}
const APP_ROOT = appRoot();
// relative data paths in the config resolve from here: the repository when run from source; the node's own folder
// when the SIPRec Node app runs the console (SIPREC_CONSOLE_HOME)
const ROOT = process.env.SIPREC_CONSOLE_HOME ? path.resolve(process.env.SIPREC_CONSOLE_HOME) : APP_ROOT;

/** Resolves a configured path relative to the root and makes sure it exists. */
function ensure(p) {
  const abs = path.isAbsolute(p) ? p : path.join(ROOT, p);
  fs.mkdirSync(abs, { recursive: true });
  return abs;
}

module.exports = {
  ROOT,
  APP_ROOT,
  /** a file shipped with the console, e.g. app('server', 'migrations') */
  app: (...parts) => path.join(APP_ROOT, ...parts),
  ensure,
  dataDir: () => ensure(process.env.CONSOLE_DATA_DIR || 'data'),
  exportsDir: () => ensure(path.join(process.env.CONSOLE_DATA_DIR || 'data', 'exports')),
  cacheDir: () => ensure(path.join(process.env.CONSOLE_DATA_DIR || 'data', 'cache', 'replay')),
  incomingDir: () => ensure(path.join(process.env.CONSOLE_DATA_DIR || 'data', 'incoming')),
  upgradesDir: () => ensure(path.join(process.env.CONSOLE_DATA_DIR || 'data', 'upgrades')),
};
