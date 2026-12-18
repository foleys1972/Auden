#!/usr/bin/env node
'use strict';
/**
 * Native SIPREC recorder node.
 *
 *   node recorder/index.js [--config recorder/recorder.json]
 *
 * recorder.json:
 *   {
 *     "consoleUrl": "http://127.0.0.1:3040",
 *     "token": "rec_1_…",                 // from Console → Integrations → Recorders (shown once)
 *     "advertiseIp": "192.168.1.50",      // address the SBC sends audio to (put in SDP)
 *     "spoolDir": "recorder/spool"        // optional
 *   }
 * Everything else (SIP port, TCP/UDP, RTP port range, allowed SBC addresses) comes from the console's
 * Settings → Recorder, cached locally so the recorder still starts if the console is unreachable.
 * Any of those can be overridden in recorder.json (sipPort, tcp, udp, rtpPortMin, rtpPortMax, allowedSbcAddresses,
 * rtpTimeoutSec, maxCallSec, maxSessions).
 * Encryption: tlsPort (e.g. 5061) with tlsCert and tlsKey (PEM files) turns on SIP over TLS; srtp is "allow"
 * (SRTP and plain RTP, the default) or "require" (calls offering unencrypted audio are refused with 488).
 *
 * Capacity: each SIPREC call uses two even RTP ports, so a range of N ports holds N/4 calls. The logger takes
 * min(session limit from the console, what the port range holds) and refuses the rest with 503, which routers
 * place on another logger. Calls whose BYE never arrives are closed after rtpTimeoutSec without audio
 * (default 60, not while on hold), and optionally after maxCallSec. The source is then sent a BYE (byeOnClose,
 * on by default) and the call's RTP ports rest for 5 minutes before another call is given them.
 */
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { createLogger } = require('../common/logging');
const { ConsoleClient } = require('../common/console-client');
const { Uploader } = require('./lib/uploader');
const { readUpgradeState, writeUpgradeState, upgradeResultOf } = require('./lib/upgrade-state');
const { SourceRefresh } = require('./lib/source-refresh');
const contention = require('../common/contention');
const execFileAsync = promisify(execFile);

const { Srs } = require('./lib/srs');
const codecs = require('./lib/codecs');

const VERSION = '0.1.0';
const APP_VERSION = require('../app/version');
const upgradeAgentPath = path.join(path.dirname(process.execPath), 'upgrade-logger-agent.ps1');
const UPGRADE_AGENT_VERSION = process.platform === 'win32' && process.env.SIPREC_SERVICE === '1' &&
  path.basename(process.execPath).toLowerCase() === 'siprec-node.exe' && fs.existsSync(upgradeAgentPath) ? 3 : 0;

// live calls come first on a shared server: above-normal priority (the console's processing runs below normal)
try { require('os').setPriority(require('os').constants.priority.PRIORITY_ABOVE_NORMAL); } catch { /* not allowed: normal */ }
const { log, events } = createLogger(); // stdout as before, plus a copy for the console (node events)

function arg(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : def;
}

/** The split setting: { minutes (0 = off), scope 'all' | 'speaker', align } from the console's recorder settings. */
function splitOf(x) {
  const minutes = Number((x && (x.splitMinutes !== undefined ? x.splitMinutes : x.minutes)) || 0);
  return {
    minutes: Number.isFinite(minutes) && minutes >= 5 ? Math.min(minutes, 1440) : 0,
    scope: (x && (x.splitScope || x.scope)) === 'speaker' ? 'speaker' : 'all',
    align: !!(x && (x.splitAlign !== undefined ? x.splitAlign : x.align)),
  };
}

async function main() {
  const startedAt = new Date().toISOString();
  const cfgPath = path.resolve(arg('config', path.join(__dirname, 'recorder.json')));
  if (!fs.existsSync(cfgPath)) throw new Error(`config not found: ${cfgPath} (see the header of recorder/index.js)`);
  const local = JSON.parse(fs.readFileSync(cfgPath, 'utf8').replace(/^﻿/, ''));
  if (!local.consoleUrl || !local.token) throw new Error('recorder.json needs consoleUrl and token');
  const spoolDir = path.resolve(path.dirname(cfgPath), local.spoolDir || 'spool');
  fs.mkdirSync(spoolDir, { recursive: true });
  const client = new ConsoleClient(local);
  client.attachEvents(events);

  // settings from the console; cached so a console outage never stops recording
  const cacheFile = path.join(spoolDir, '.console-config.json');
  let fromConsole;
  let configFromConsole = false;
  try {
    fromConsole = await client.config();
    configFromConsole = true;
    fs.writeFileSync(cacheFile, JSON.stringify(fromConsole, null, 2));
    log.info({ recorder: fromConsole.recorder.name }, 'configuration loaded from console');
  } catch (err) {
    if (!fs.existsSync(cacheFile)) throw new Error(`console unreachable and no cached configuration: ${err.message}`);
    fromConsole = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    log.warn({ err: err.message }, 'console unreachable — using cached configuration; recordings will be held in the spool');
  }
  const s = fromConsole.settings;
  const pick = (k, d) => (local[k] !== undefined ? local[k] : s[k] !== undefined ? s[k] : d);
  const cfg = {
    sipIp: local.sipIp || '0.0.0.0',
    sipPort: pick('sipPort', 5060),
    tcp: pick('tcp', true),
    udp: pick('udp', true),
    rtpIp: local.rtpIp || '0.0.0.0',
    rtpPortMin: pick('rtpPortMin', 16384),
    rtpPortMax: pick('rtpPortMax', 32768),
    // allowed sources = SBC list (console settings or local override) + the IPs of this recorder's integration pool (e.g. CUCM nodes)
    allowedSbcAddresses: [...new Set([...pick('allowedSbcAddresses', []), ...(fromConsole.allowedSources || [])])],
    // lab only: with no allowed addresses, accept from anyone. Read from recorder.json only, never from the console
    allowAnySource: local.allowAnySource === true,
    advertiseIp: local.advertiseIp || '127.0.0.1',
    // the console's per-logger limit (Integrations → Recorders), unless overridden locally; kept up to date from heartbeats
    maxSessions: local.maxSessions || (fromConsole.recorder && fromConsole.recorder.maxSessions) || 500,
    // ends calls whose BYE never arrives: no RTP for this long (0 = off), and an optional maximum call length (0 = off)
    rtpTimeoutSec: pick('rtpTimeoutSec', 60),
    maxCallSec: pick('maxCallSec', 0),
    // long calls cut into recordings of a set length (open speaker lines); kept up to date from heartbeats
    split: splitOf(local.split !== undefined ? local.split : s),
    // a call this logger closes itself (no audio, session timer, maximum length) sends its source a BYE, so the
    // source stops sending to ports about to be reused; "byeOnClose": false in recorder.json turns that off
    byeOnClose: local.byeOnClose !== false,
    // ffmpeg decodes G.722 / G.729 calls when they end (found next to the program or in the install folder if not set)
    ffmpegPath: local.ffmpegPath || null,
    // SIP over TLS (0 = off): the certificate and key are PEM files on this server
    tlsPort: pick('tlsPort', 0),
    tlsCert: local.tlsCert ? path.resolve(path.dirname(cfgPath), local.tlsCert) : null,
    tlsKey: local.tlsKey ? path.resolve(path.dirname(cfgPath), local.tlsKey) : null,
    // SRTP (SDES keys in the SDP): allow = record SRTP and plain RTP; require = refuse calls whose audio is not encrypted
    srtp: pick('srtp', 'allow'),
    // console id of this logger, carried in the dialog's To-tag so any router can route in-dialog requests
    recorderId: (fromConsole.recorder && fromConsole.recorder.id) || Number((/^rec_(\d+)_/.exec(local.token) || [])[1]) || null,
    spoolDir,
  };

  const sourceRefresh = new SourceRefresh({ client, cfg, local, recorderId: cfg.recorderId, log,
    stateFile: path.join(spoolDir, '.source-admission.json') });
  let sourceRefreshEnabled = configFromConsole && fromConsole.sourceAdmissionProtocol === 1;
  if (configFromConsole) {
    try { sourceRefresh.apply(fromConsole); } catch (err) {
      log.warn({ err: err.message }, 'initial source configuration cannot be acknowledged');
    }
  }

  // SIPREC/Cisco stay on the SIP listener. An IPTrade recorder-API source is answered here on TCP; a router forwards the turret's session.
  const groupSources = Array.isArray(fromConsole.sources) ? fromConsole.sources : [];
  const vrcSources = groupSources.filter((s) => s.type === 'bt_vrcommand');
  const runVrc = vrcSources.length > 0;
  const runSip = groupSources.some((s) => s.type !== 'bt_vrcommand') || !runVrc;
  const rtpMin = cfg.rtpPortMin;
  const rtpMax = cfg.rtpPortMax;
  if (runSip && runVrc) {
    const mid = Math.floor((rtpMin + rtpMax) / 2);
    cfg.rtpPortMax = Math.max(rtpMin, mid - 1);
    log.warn('this group records through routers and through the IPTrade recorder API; the audio ports are split between the two');
  }
  const srs = runSip ? new Srs({ cfg, log }) : null;
  if (srs) {
    await srs.start();
    contention.addPressure(() => srs.holdBackground()); // calls being set up: decoding and uploading wait
  }
  let vrc = null;
  if (runVrc) {
    const { Engine } = require('../vrc/lib/engine');
    vrc = new Engine({
      bindings: vrcSources.map((s) => ({
        port: s.listenPort || 2068, integrationId: s.id, allowed: s.allowed || [],
        keepAliveMs: s.keepAliveMs || 0, maxStations: s.maxStations || 200, maxCalls: s.maxCalls || 32,
      })),
      advertiseIp: cfg.advertiseIp, listenIp: cfg.sipIp, rtpIp: cfg.rtpIp,
      rtpPortMin: runSip ? cfg.rtpPortMax + 1 : rtpMin, rtpPortMax: rtpMax,
      spoolDir, allowAny: cfg.allowAnySource === true, log,
    });
    vrc.routerPeers = fromConsole.routerPeers || [];
    await vrc.start();
  }
  const media = {
    get mode() { return (srs || vrc).mode; },
    set mode(v) { if (srs) srs.mode = v; if (vrc) vrc.mode = v; },
    activeCalls: () => (srs ? srs.activeCalls() : 0) + (vrc ? vrc.activeCalls() : 0),
    load: () => (srs ? srs.load() : 0) + (vrc ? vrc.activeCalls() : 0),
    liveCalls: () => [...(srs ? srs.liveCalls() : []), ...(vrc ? vrc.liveCalls() : [])],
    get listening() { return [srs && srs.listening, vrc && vrc.listening].filter(Boolean).join(' '); },
    get portCapacity() { return srs ? srs.portCapacity : undefined; },
    capacity: () => (srs ? srs.capacity() : 0),
    stop: async () => { if (srs) await srs.stop(); if (vrc) await vrc.stop(); },
  };
  const uploader = new Uploader({ spoolDir, client, log });
  uploader.start();

  // desired mode comes back in every heartbeat; a local drain.flag in the spool folder drains the node even with no console
  const drainFlag = path.join(spoolDir, 'drain.flag');
  const upgradeStateFile = path.join(spoolDir, '.upgrade-state.json');
  let upgradeInFlight = false;
  let consoleMode = (fromConsole.recorder && fromConsole.recorder.mode) || 'active';
  let consoleMove = !!(fromConsole.recorder && fromConsole.recorder.moveCalls);
  // drain.flag: maintenance only once no call is in progress and every recording has been uploaded (spool empty),
  // the same rule the console applies, so the node is safe to switch off or replace.
  // A local flag also releases IPTrade sessions, the same as "move calls" from the console.
  const applyMode = (spoolSessions = uploader.usage().sessions) => {
    const localDrain = fs.existsSync(drainFlag);
    const releasing = localDrain || consoleMove;
    if (vrc && vrc.moveCalls !== releasing) vrc.moveCalls = releasing;
    const want = localDrain ? (media.activeCalls() === 0 && spoolSessions === 0 ? 'maintenance' : 'draining') : consoleMode;
    if (want !== media.mode) {
      const vrcNote = vrc && want !== 'active' ? (releasing ? ' IPTrade control sessions are closing so turrets fail over.' : ' New IPTrade sessions are closed; calls already recording here finish.') : '';
      log.warn({ from: media.mode, to: want, by: localDrain ? 'local drain.flag' : 'console' }, want === 'active' ? 'back in service — accepting new calls' : `draining — refusing new calls, calls in progress continue.${vrcNote}`);
      media.mode = want;
    }
  };
  applyMode();
  let stopping = null;
  const startUpgrade = async (job) => {
    if (upgradeInFlight) return;
    upgradeInFlight = true;
    const packageDir = path.join(spoolDir, '.upgrades');
    const packagePath = path.join(packageDir, `${job.id}.zip`);
    const failed = (err) => {
      writeUpgradeState(upgradeStateFile, { id: job.id, status: 'failed', version: job.version, error: String(err.message || err).slice(0, 500) });
      log.error({ requestId: job.id, err: err.message || String(err) }, 'logger upgrade could not be started');
      upgradeInFlight = false;
    };
    try {
      if (!UPGRADE_AGENT_VERSION) throw new Error('Logger is not running with the installed Windows upgrade agent');
      fs.mkdirSync(packageDir, { recursive: true });
      await client.downloadUpgrade(job.id, job.url, packagePath, job.sha256, job.sizeBytes);
      writeUpgradeState(upgradeStateFile, { id: job.id, status: 'installing', version: job.version });
      await client.upgradeStatus(job.id);
      if (!fs.existsSync(upgradeAgentPath)) throw new Error('Signed upgrade agent is missing; install the bootstrap package first');
      const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      await execFileAsync(powershell, [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'AllSigned', '-File', upgradeAgentPath,
        '-InstanceName', fromConsole.recorder.name, '-PackagePath', packagePath, '-StatePath', upgradeStateFile,
        '-ExpectedVersion', job.version, '-ExpectedSha256', job.sha256, '-ParentPid', String(process.pid), '-Schedule',
      ], { windowsHide: true, timeout: 180000 });
      await shutdown(true);
    } catch (err) {
      failed(err.stderr ? new Error(`${err.message}: ${err.stderr.trim()}`) : err);
    }
  };
  const beat = async () => {
    const u = uploader.usage();
    const upgradeState = readUpgradeState(upgradeStateFile, log);
    const upgradeResult = upgradeResultOf(upgradeState);
    const sourceAdmission = sourceRefresh.acknowledgement();
    try {
      const r = await client.heartbeat({
        // activeCalls includes calls still being set up, so routers see a burst straight away
        version: VERSION, appVersion: APP_VERSION, upgradeAgentVersion: UPGRADE_AGENT_VERSION, startedAt,
        ...(sourceAdmission ? { sourceAdmission } : {}),
        ...(upgradeResult ? { upgradeResult } : {}),
        activeCalls: media.load(), liveCalls: media.liveCalls(), spoolSessions: u.sessions, spoolBytes: u.bytes,
        uploadErrors: uploader.errors, lastUploadError: uploader.lastError, sipListening: media.listening,
        // only a SIP listener is a place routers can send to; a recorder-API logger is reached by the turret directly
        ...(srs ? { sipAddress: `${cfg.advertiseIp}:${cfg.sipPort}` } : {}),
        actualMode: media.mode,
        decoding: codecs.decodeLoad(), // G.722 / G.729 / Opus calls being decoded and waiting
        contention: contention.snapshot(), // how busy the server is; background work waits while it is
        portCapacity: media.portCapacity, capacity: media.capacity(), rtpPorts: `${rtpMin}-${rtpMax}`,
        ...(vrc && vrc.endpoints.length ? { vrcListeners: vrc.endpoints } : {}),
      });
      sourceRefreshEnabled = !!r && r.sourceAdmissionProtocol === 1;
      if (!sourceRefreshEnabled) sourceRefresh.confirmed = false;
      if (cfg.sourceAdmissionEnforced && Array.isArray(r && r.routerPeers) && r.routerPeers.length) {
        try { sourceRefresh.noteRouters(r.routerPeers); } catch (err) {
          sourceRefresh.confirmed = false;
          log.error({ err: err.message }, 'could not persist router addresses for source admission');
        }
      }
      if (r && r.mode) consoleMode = r.mode;
      if (r && r.upgradeHealthAccepted && upgradeState && upgradeState.id === r.upgradeHealthAccepted.id &&
          upgradeState.status === 'installing') {
        const current = readUpgradeState(upgradeStateFile, log);
        if (current && current.id === upgradeState.id && current.status === 'installing') {
          writeUpgradeState(upgradeStateFile, {
            id: r.upgradeHealthAccepted.id, status: 'completed', version: r.upgradeHealthAccepted.version,
          });
        }
      }
      if (upgradeState && r && r.upgradeResultAccepted) {
        const current = readUpgradeState(upgradeStateFile, log);
        if (current && current.id === upgradeState.id && current.status === upgradeState.status) {
          fs.rmSync(upgradeStateFile, { force: true });
          fs.rmSync(path.join(spoolDir, '.upgrades', `${upgradeState.id}.zip`), { force: true });
        }
      }
      if (r && r.upgrade && !upgradeInFlight) startUpgrade(r.upgrade).catch((err) => log.error({ err: err.message }, 'logger upgrade agent failed'));
      if (r && typeof r.moveCalls === 'boolean') consoleMove = r.moveCalls;
      if (vrc && Array.isArray(r && r.routerPeers)) vrc.routerPeers = r.routerPeers;
      if (r && r.split && local.split === undefined) {
        const next = splitOf(r.split);
        if (JSON.stringify(next) !== JSON.stringify(cfg.split)) { log.info({ from: cfg.split, to: next }, 'recording length for long calls changed in the console'); cfg.split = next; }
      }
      if (r && r.maxSessions && !local.maxSessions && r.maxSessions !== cfg.maxSessions) {
        log.info({ from: cfg.maxSessions, to: r.maxSessions }, 'session limit changed in the console');
        cfg.maxSessions = r.maxSessions;
      }
      if (r && r.restart && !stopping) {
        log.warn({ requestId: r.restart.id }, 'console requested a safe logger restart');
        await shutdown(true);
      }
    } catch (err) {
      log.warn({ err: err.message }, 'heartbeat failed (console unreachable?) — still recording');
    }
    applyMode(u.sessions);
  };
  beat();
  const hb = setInterval(beat, 5000);
  if (sourceRefreshEnabled) sourceRefresh.refresh();
  const sourceTimer = setInterval(() => { if (sourceRefreshEnabled) sourceRefresh.refresh(); }, 5000);
  // tell the console straight away when a recording starts or ends (live view); checked every 0.5 s
  let liveSig = '';
  let beating = false;
  const liveWatch = setInterval(async () => {
    const sig = media.liveCalls().map((c) => c.key).sort().join(',');
    if (sig === liveSig || beating) return;
    liveSig = sig;
    beating = true;
    try { await beat(); } finally { beating = false; }
  }, 500);

  const shutdown = (restart = false) => {
    if (stopping) return stopping;
    stopping = (async () => {
      log.info('stopping: closing active recordings so nothing is lost');
      clearInterval(hb);
      clearInterval(liveWatch);
      clearInterval(sourceTimer);
      try {
        await media.stop();
        await uploader.runOnce();
      } catch (err) {
        log.error({ err: err.message }, 'clean shutdown did not finish; exiting so the service manager can recover');
      } finally {
        uploader.stop();
        process.exit(restart ? 1 : 0);
      }
    })();
    return stopping;
  };
  process.on('SIGINT', () => shutdown());
  process.on('SIGTERM', () => shutdown());
}

main().catch((err) => {
  log.error({ err: err.message }, 'recorder failed to start');
  process.exit(1);
});
