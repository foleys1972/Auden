'use strict';
/**
 * Windows plumbing for the node app: elevation, the Windows service (via siprec-service.exe), firewall rules and
 * the Defender exclusion for the spool. Everything goes through sc.exe / netsh / PowerShell with argument arrays.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync, execFile } = require('child_process');
const store = require('./store');

const run = (cmd, args) => new Promise((resolve) => {
  execFile(cmd, args, { windowsHide: true, timeout: 60000 }, (err, stdout, stderr) => resolve({ code: err ? (err.code ?? 1) : 0, out: `${stdout}${stderr}`.trim() }));
});

function isElevated() {
  try { execFileSync('net', ['session'], { stdio: 'ignore', windowsHide: true }); return true; } catch { return false; }
}

const serviceName = (instance) => `SIPRec-${instance}`;

async function serviceState(instance) {
  const r = await run('sc.exe', ['query', serviceName(instance)]);
  if (r.code !== 0) return { installed: false, state: 'not installed' };
  const m = /STATE\s+:\s+\d+\s+(\w+)/.exec(r.out);
  const q = await run('sc.exe', ['qc', serviceName(instance)]);
  const start = (/START_TYPE\s+:\s+\d+\s+(\w+)/.exec(q.out) || [])[1] || '';
  return { installed: true, state: m ? m[1].toLowerCase().replace('_', ' ') : 'unknown', startType: start.toLowerCase() };
}

function hostExe() { return path.join(store.exeDir(), 'siprec-service.exe'); }

async function installService(node) {
  if (!fs.existsSync(hostExe())) throw new Error(`siprec-service.exe not found next to the app (${hostExe()})`);
  const name = serviceName(node.instance);
  const bin = `"${hostExe()}" ${node.instance} "${store.dataDir()}"`;
  const label = { logger: 'Capture logger', router: 'Capture router', importer: 'Capture import', transcriber: 'Transcription' }[node.role] || node.role;
  let r = await run('sc.exe', ['create', name, 'binPath=', bin, 'start=', 'auto', 'DisplayName=', `Auden ${label} (${node.instance})`]);
  if (r.code !== 0) throw new Error(r.out || 'sc create failed');
  await run('sc.exe', ['description', name, `Auden ${label} "${node.instance}". Settings: the Auden app.`]);
  // restart on failure: 5 s, 5 s, then 30 s; the failure count resets after a day
  r = await run('sc.exe', ['failure', name, 'reset=', '86400', 'actions=', 'restart/5000/restart/5000/restart/30000']);
  return { ok: true };
}

async function serviceAction(instance, action) {
  const name = serviceName(instance);
  if (action === 'uninstall') {
    await run('sc.exe', ['stop', name]);
    await waitFor(instance, (s) => s.state === 'stopped' || !s.installed, 40000);
    const r = await run('sc.exe', ['delete', name]);
    if (r.code !== 0) throw new Error(r.out);
    return { ok: true };
  }
  if (action === 'restart') {
    await run('sc.exe', ['stop', name]);
    await waitFor(instance, (s) => s.state === 'stopped', 40000);
    action = 'start';
  }
  const r = await run('sc.exe', [action === 'start' ? 'start' : 'stop', name]);
  if (r.code !== 0 && !/1056|1062/.test(r.out)) throw new Error(r.out); // already running / not started
  await waitFor(instance, (s) => (action === 'start' ? s.state === 'running' : s.state === 'stopped'), 40000);
  return { ok: true };
}

async function waitFor(instance, pred, ms) {
  const end = Date.now() + ms;
  for (;;) {
    const s = await serviceState(instance);
    if (pred(s) || Date.now() > end) return s;
    await new Promise((r) => setTimeout(r, 1000));
  }
}

/** Inbound rules for this node's ports, limited to the given remote addresses (empty = any). */
async function openFirewall(node, { sipPort, rtpMin, rtpMax, webPort, remote }) {
  await closeFirewall(node);
  const base = (suffix) => `SIPRec ${node.instance} ${suffix}`;
  const remoteArgs = remote && remote.length ? [`remoteip=${remote.join(',')}`] : [];
  const rules = [];
  if (sipPort) {
    rules.push(['name=' + base('SIP TCP'), 'protocol=TCP', `localport=${sipPort}`]);
    rules.push(['name=' + base('SIP UDP'), 'protocol=UDP', `localport=${sipPort}`]);
  }
  if (rtpMin && rtpMax) rules.push(['name=' + base('RTP'), 'protocol=UDP', `localport=${rtpMin}-${rtpMax}`]);
  if (webPort) rules.push(['name=' + base('Web'), 'protocol=TCP', `localport=${webPort}`]);
  for (const r of rules) {
    const out = await run('netsh', ['advfirewall', 'firewall', 'add', 'rule', ...r, 'dir=in', 'action=allow', 'profile=any', ...remoteArgs]);
    if (out.code !== 0) throw new Error(out.out);
  }
  return { rules: rules.length };
}

async function closeFirewall(node) {
  for (const s of ['SIP TCP', 'SIP UDP', 'RTP', 'Web']) await run('netsh', ['advfirewall', 'firewall', 'delete', 'rule', `name=SIPRec ${node.instance} ${s}`]);
}

async function firewallRules(node) {
  const r = await run('netsh', ['advfirewall', 'firewall', 'show', 'rule', `name=all`]);
  const names = (r.out.match(/Rule Name:\s+(.+)/g) || []).map((x) => x.replace(/Rule Name:\s+/, '').trim());
  return names.filter((n) => n.startsWith(`SIPRec ${node.instance} `));
}

async function defenderExclude(dir) {
  const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Add-MpPreference -ExclusionPath $args[0]', dir]);
  if (r.code !== 0) throw new Error(r.out || 'Add-MpPreference failed');
  return { ok: true };
}

function tailLog(node, lines = 200) {
  const dir = path.join(node.dir, 'logs');
  const f = path.join(dir, 'node.log');
  if (!fs.existsSync(f)) return [];
  const size = fs.statSync(f).size;
  const fd = fs.openSync(f, 'r');
  const len = Math.min(size, 256 * 1024);
  const buf = Buffer.alloc(len);
  fs.readSync(fd, buf, 0, len, size - len);
  fs.closeSync(fd);
  return buf.toString('utf8').split(/\r?\n/).filter(Boolean).slice(-lines);
}

/** Opens the settings window: Edge in app mode (no browser chrome), else the default browser. */
function openWindow(url) {
  const edge = ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].find((p) => fs.existsSync(p));
  if (edge) execFile(edge, [`--app=${url}`, '--window-size=1180,820', '--no-first-run'], { windowsHide: false }, () => {});
  else execFile('cmd.exe', ['/c', 'start', '', url], { windowsHide: true }, () => {});
}

/** Re-runs this program elevated (UAC prompt) with the same arguments. */
function relaunchElevated() {
  const exe = process.execPath;
  const args = process.argv.slice(process.execPath.toLowerCase().endsWith('node.exe') ? 1 : 2).concat('--elevated');
  const quoted = args.map((a) => `'${String(a).replace(/'/g, "''")}'`).join(',');
  execFileSync('powershell.exe', ['-NoProfile', '-Command', `Start-Process -FilePath '${exe.replace(/'/g, "''")}' -Verb RunAs${args.length ? ` -ArgumentList ${quoted}` : ''}`], { windowsHide: true });
}

module.exports = { isElevated, serviceName, serviceState, installService, serviceAction, openFirewall, closeFirewall, firewallRules, defenderExclude, tailLog, openWindow, relaunchElevated };
