'use strict';
/**
 * Where the node app keeps things. One folder per node instance:
 *   %ProgramData%\SIPRec\nodes\<instance>\node.json     role, log level
 *   %ProgramData%\SIPRec\nodes\<instance>\config.json   the role's settings (recorder.json / router.json / importer.json format)
 *   %ProgramData%\SIPRec\nodes\<instance>\spool\        recordings / imports waiting for upload
 *   %ProgramData%\SIPRec\nodes\<instance>\logs\         written by the Windows service
 * config.json holds the node's console token, so the folder is limited to Administrators and SYSTEM.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROLES = ['console', 'logger', 'router', 'importer']; // Auden Transcription (whisper.cpp) is retired: Auden Oversight transcribes
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

function dataDir() {
  const i = process.argv.indexOf('--data');
  if (i >= 0 && process.argv[i + 1]) return path.resolve(process.argv[i + 1]);
  return process.env.SIPREC_DATA || path.join(process.env.ProgramData || 'C:\\ProgramData', 'SIPRec');
}
const nodesDir = () => path.join(dataDir(), 'nodes');
const nodeDir = (instance) => {
  if (!NAME_RE.test(instance)) throw new Error('Node names use lower-case letters, digits and dashes (max 40)');
  return path.join(nodesDir(), instance);
};

/** Program folder: next to siprec-node.exe when packaged, the repository root when run from source. */
function exeDir() {
  const base = path.basename(process.execPath).toLowerCase();
  return base === 'node.exe' || base === 'node' ? path.join(__dirname, '..') : path.dirname(process.execPath);
}

const readJson = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')); } catch { return d; } };
const writeJson = (p, v) => { const tmp = `${p}.tmp`; fs.writeFileSync(tmp, JSON.stringify(v, null, 2)); fs.renameSync(tmp, p); };

/** Restricts a folder to Administrators and SYSTEM (only possible when running elevated). */
function lockDown(dir) {
  try {
    execFileSync('icacls', [dir, '/inheritance:r', '/grant:r', '*S-1-5-32-544:(OI)(CI)F', '*S-1-5-18:(OI)(CI)F', '/T', '/C', '/Q'], { windowsHide: true, stdio: 'ignore' });
    return true;
  } catch { return false; }
}

function defaults(role, dir) {
  if (role === 'console') return { host: '0.0.0.0', port: 3040, dbHost: '127.0.0.1', dbPort: 5432, dbName: 'siprec', dbUser: 'siprec', dataDir: path.join(dir, 'data') };
  if (role === 'logger') return { consoleUrl: '', token: '', advertiseIp: '', sipIp: '0.0.0.0', rtpIp: '0.0.0.0', spoolDir: path.join(dir, 'spool') };
  if (role === 'router') return { consoleUrl: '', token: '', sipIp: '0.0.0.0', sipPort: 5060, advertiseIp: '' };
  return { consoleUrl: '', token: '', spoolDir: path.join(dir, 'spool'), tmpDir: path.join(dir, 'tmp'), maxParallel: 2,
    ffmpegPath: path.join(exeDir(), 'ffmpeg.exe'), ffprobePath: path.join(exeDir(), 'ffprobe.exe') };
}

function list() {
  if (!fs.existsSync(nodesDir())) return [];
  return fs.readdirSync(nodesDir()).filter((n) => NAME_RE.test(n) && fs.existsSync(path.join(nodesDir(), n, 'node.json')))
    .map((n) => get(n));
}

function get(instance) {
  const dir = nodeDir(instance);
  const meta = readJson(path.join(dir, 'node.json'), null);
  if (!meta) return null;
  return { instance, ...meta, dir, config: readJson(path.join(dir, 'config.json'), {}) };
}

function create(instance, role, { elevated }) {
  if (!ROLES.includes(role)) throw new Error('role must be console, logger, router or importer');
  const dir = nodeDir(instance);
  if (fs.existsSync(path.join(dir, 'node.json'))) throw new Error(`A node called ${instance} already exists on this server`);
  fs.mkdirSync(path.join(dir, 'logs'), { recursive: true });
  writeJson(path.join(dir, 'node.json'), { role, logLevel: 'info', createdAt: new Date().toISOString() });
  writeJson(path.join(dir, 'config.json'), defaults(role, dir));
  if (elevated) lockDown(dir);
  return get(instance);
}

function saveConfig(instance, config) { writeJson(path.join(nodeDir(instance), 'config.json'), config); }
function saveMeta(instance, meta) {
  const p = path.join(nodeDir(instance), 'node.json');
  writeJson(p, { ...readJson(p, {}), ...meta });
}
function remove(instance) { fs.rmSync(nodeDir(instance), { recursive: true, force: true }); }

module.exports = { ROLES, NAME_RE, dataDir, nodesDir, nodeDir, exeDir, list, get, create, saveConfig, saveMeta, remove, lockDown, readJson };
