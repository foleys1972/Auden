#!/usr/bin/env node
'use strict';
/**
 * Builds the SIPRec Node app for Windows: dist\SIPRec-Node\
 *   siprec-node.exe     the app: settings window + console / logger / router / import server (Node single executable)
 *   console            the console's own files: database updates, web UI, speech model, default settings
 *   siprec-service.exe  Windows service host (compiled with the .NET Framework csc that ships with Windows)
 *   ffmpeg.exe, ffprobe.exe  used by import servers
 *   upgrade-logger.ps1, upgrade-logger-agent.ps1 signed rolling-upgrade tools for logger services
 *   README.txt
 * and dist\SIPRec-Node-<version>.zip.
 *
 *   node scripts/build-node-app.js [--no-sign]
 * Signing: when a code-signing certificate is in Cert:\CurrentUser\My, the executables and upgrade script are signed with it.
 * scripts\new-signing-cert.ps1 makes a self-signed one for home and lab use. SIPREC_SIGN_THUMBPRINT picks a
 * certificate, and SIPREC_SIGN_REQUIRED=1 fails the build when none is found.
 * Needs: the Node.js version the app should embed (this one), npm access for esbuild and postject (pinned below).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const OUT = path.join(DIST, 'SIPRec-Node');
const WORK = path.join(DIST, '.app-build');
const VERSION = require('../app/version');
const ESBUILD = 'esbuild@0.24.0';
const POSTJECT = 'postject@1.0.0-alpha.6';
const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: 'inherit', cwd: ROOT, shell: cmd.endsWith('.cmd'), ...opts });

fs.rmSync(OUT, { recursive: true, force: true });
fs.rmSync(WORK, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
fs.mkdirSync(WORK, { recursive: true });

console.log('1/6 bundling the app (esbuild)');
const bundle = path.join(WORK, 'bundle.cjs');
sh(npx, ['--yes', ESBUILD, 'app/main.js', '--bundle', '--platform=node', '--target=node24', '--format=cjs',
  `--outfile=${bundle}`, '--loader:.html=text', '--external:cpu-features', '--external:*.node', '--external:pg-native', '--external:onnxruntime-node',
  '--log-level=warning']);

console.log('2/6 preparing the single-executable blob');
const blob = path.join(WORK, 'sea.blob');
fs.writeFileSync(path.join(WORK, 'sea-config.json'), JSON.stringify({ main: bundle, output: blob, disableExperimentalSEAWarning: true, useCodeCache: false }));
sh(process.execPath, ['--experimental-sea-config', path.join(WORK, 'sea-config.json')]);

console.log('3/6 creating siprec-node.exe');
const exe = path.join(OUT, 'siprec-node.exe');
fs.copyFileSync(process.execPath, exe);
stripSignature(exe); // the copied node.exe signature would be broken by the injection and blocks re-signing
sh(npx, ['--yes', POSTJECT, exe, 'NODE_SEA_BLOB', blob, '--sentinel-fuse', 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2', '--overwrite']);

console.log('4/6 compiling siprec-service.exe');
const csc = path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
sh(csc, ['/nologo', '/optimize+', '/target:exe', `/out:${path.join(OUT, 'siprec-service.exe')}`, '/reference:System.ServiceProcess.dll',
  path.join(ROOT, 'app', 'service-host', 'SiprecService.cs')]);

console.log('5/6 adding the console files, ffmpeg and the README');
// the console reads these from disk (server/paths.js finds them in "console" next to the exe)
if (!fs.existsSync(path.join(ROOT, 'web', 'dist', 'index.html'))) sh(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['--prefix', 'web', 'run', 'build']);
const C = path.join(OUT, 'console');
const copy = (from, to = from) => fs.cpSync(path.join(ROOT, from), path.join(C, to), { recursive: true });
copy('config/default.json');
copy('server/migrations');
copy('server/models');
copy('server/services/evidence-verify-offline.js');
copy('web/dist');
fs.writeFileSync(path.join(C, 'package.json'), JSON.stringify({ name: 'siprec-console-files', private: true, version: require('../package.json').version }, null, 2));
// speech detection (Silero VAD): onnxruntime is a native module, loaded from here; only its Windows x64 binaries
copy('node_modules/onnxruntime-common');
for (const f of ['package.json', 'dist']) copy(`node_modules/onnxruntime-node/${f}`);
const napi = fs.readdirSync(path.join(ROOT, 'node_modules', 'onnxruntime-node', 'bin')).find((d) => d.startsWith('napi-'));
copy(`node_modules/onnxruntime-node/bin/${napi}/win32/x64`);

for (const f of ['ffmpeg.exe', 'ffprobe.exe']) {
  if (fs.existsSync(path.join(ROOT, f))) fs.copyFileSync(path.join(ROOT, f), path.join(OUT, f));
  else console.warn(`  ${f} not found in the repository root — import servers will need it on PATH`);
}
fs.writeFileSync(path.join(OUT, 'README.txt'), [
  `Auden ${VERSION}`,
  '',
  'One program for Auden Capture: console, logger, router and import server. Transcription is done by Auden Oversight.',
  '',
  '1. Copy this folder to the server, e.g. C:\\Program Files\\Auden.',
  '   If SIPRec-Home-CodeSigning.cer is included, trust it once per machine from an administrator PowerShell:',
  '     powershell -ExecutionPolicy Bypass -File trust-signing-cert.ps1',
  '2. Run siprec-node.exe (it asks for administrator rights) and click "Add a node".',
  '3. Auden Capture (first, one per system): choose "Auden Capture", enter the PostgreSQL database, "Test database",',
  '   then "Install and start service" and "Open the web port". Sign in to it in a browser.',
  '4. Logger, router or import server: choose the role and enter the console address. The app asks to',
  '   join; approve it in Auden Capture (Integrations > Recorders > Join requests, check the code). It connects by itself.',
  '   Then fill in the settings, "Test connection", and "Install and start service".',
  '5. Loggers and routers: "Open ports for allowed callers". Loggers and import servers: "Exclude spool from Defender".',
  '6. For a signed rolling logger upgrade, run upgrade-logger.ps1 from an elevated PowerShell on that logger host.',
  '   After this one-time bootstrap, Administrators can upload signed releases in Topology & maintenance and upgrade one logger at a time.',
  '   The signed release manifest verifies every package file. The logger drains safely first; other loggers continue recording.',
  '   Cisco BiB calls finish on the old logger.',
  '',
  'Settings, spool and logs: %ProgramData%\\SIPRec\\nodes\\<node name>\\ (Administrators and SYSTEM only).',
  'Windows service: "SIPRec-<node name>", shown as Auden Capture. Run siprec-node.exe again at any time to change settings.',
  'Routers belong on their own servers, not on logger hosts.',
  '',
].join('\r\n'));
fs.copyFileSync(path.join(ROOT, 'scripts', 'upgrade-logger.ps1'), path.join(OUT, 'upgrade-logger.ps1'));
fs.copyFileSync(path.join(ROOT, 'scripts', 'upgrade-logger-agent.ps1'), path.join(OUT, 'upgrade-logger-agent.ps1'));
fs.writeFileSync(path.join(OUT, 'version.txt'), `${VERSION}\r\n`);
fs.copyFileSync(path.join(ROOT, 'scripts', 'trust-signing-cert.ps1'), path.join(OUT, 'trust-signing-cert.ps1'));

console.log('6/6 signing');
const signFiles = process.argv.includes('--no-sign') ? null : ['siprec-node.exe', 'siprec-service.exe', 'upgrade-logger.ps1', 'upgrade-logger-agent.ps1'].map((f) => path.join(OUT, f));
const signed = signFiles ? sign(signFiles) : null;
const pub = path.join(ROOT, 'dist', 'SIPRec-Home-CodeSigning.cer');
if (signed && fs.existsSync(pub)) fs.copyFileSync(pub, path.join(OUT, 'SIPRec-Home-CodeSigning.cer'));
const manifestFile = path.join(OUT, 'release-manifest.psd1');
const manifestFiles = walkFiles(OUT).map((file) => {
  const relative = path.relative(OUT, file).split(path.sep).join('\\').replace(/'/g, "''");
  const digest = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  return `    '${relative}' = '${digest}'`;
});
fs.writeFileSync(manifestFile, [
  '@{',
  `  version = '${VERSION}'`,
  '  upgradeProtocol = 3',
  '  files = @{',
  ...manifestFiles,
  '  }',
  '}',
  '',
].join('\r\n'));
if (signed && sign([manifestFile]) !== signed) {
  throw new Error('Release manifest was signed by a different certificate than the application files');
}

const size = (f) => `${(fs.statSync(path.join(OUT, f)).size / 1048576).toFixed(1)} MB`;
fs.rmSync(WORK, { recursive: true, force: true });
const zip = path.join(DIST, `SIPRec-Node-${VERSION}.zip`);
fs.rmSync(zip, { force: true });
const psLiteral = (value) => `'${value.replace(/'/g, "''")}'`;
try {
  sh('powershell.exe', ['-NoProfile', '-Command',
    `$ErrorActionPreference = 'Stop'; Compress-Archive -Path ${psLiteral(`${OUT}\\*`)} -DestinationPath ${psLiteral(zip)} -ErrorAction Stop`]);
} catch (err) {
  fs.rmSync(zip, { force: true });
  throw err;
}
console.log(`\nbuilt ${OUT}\n  siprec-node.exe ${size('siprec-node.exe')}, siprec-service.exe ${size('siprec-service.exe')}\n  ${zip}\n  ${signed ? `signed by ${signed}` : 'not signed'}`);

function sign(files) {
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, 'scripts', 'sign-files.ps1'), '-Files', files.join(',')];
  if (process.env.SIPREC_SIGN_THUMBPRINT) args.push('-Thumbprint', process.env.SIPREC_SIGN_THUMBPRINT.replace(/[^0-9A-Fa-f]/g, ''));
  const out = execFileSync('powershell.exe', args, { encoding: 'utf8' });
  if (/^NOCERT/m.test(out)) {
    const msg = 'no code-signing certificate found; run scripts\new-signing-cert.ps1 to make one';
    if (process.env.SIPREC_SIGN_REQUIRED === '1') throw new Error(msg);
    console.warn(`  ${msg}`);
    return null;
  }
  for (const line of out.split(/\r?\n/)) {
    let m;
    if ((m = /^SIGNED (\S+) (.+)$/.exec(line))) {
      console.log(`  ${path.basename(m[2])}: ${m[1] === 'Valid' ? 'signed' : `signed, but this PC does not trust the certificate yet (${m[1]}); run trust-signing-cert.ps1 as administrator`}`);
    } else if ((m = /^NOTIMESTAMP (.+)$/.exec(line))) {
      console.warn(`  ${path.basename(m[1])}: timestamp server unreachable, signed without a timestamp`);
    }
  }
  const by = /^BY (.+)$/m.exec(out);
  return by ? by[1].trim() : 'unknown certificate';
}

function walkFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    return entry.isDirectory() ? walkFiles(file) : [file];
  });
}

// Removes the Authenticode signature (the PE certificate table) from an exe.
function stripSignature(file) {
  const buf = fs.readFileSync(file);
  const pe = buf.readUInt32LE(0x3c);
  if (buf.readUInt32LE(pe) !== 0x4550 /* 'PE\0\0' */) throw new Error(`${file} is not a PE file`);
  const opt = pe + 24;
  const magic = buf.readUInt16LE(opt);
  const dir = opt + (magic === 0x20b ? 112 : 96) + 4 * 8; // data directory 4 = certificate table
  const off = buf.readUInt32LE(dir);
  const len = buf.readUInt32LE(dir + 4);
  if (!off || !len) return;
  buf.writeUInt32LE(0, dir);
  buf.writeUInt32LE(0, dir + 4);
  fs.writeFileSync(file, off + len >= buf.length - 8 ? buf.subarray(0, off) : buf);
}
