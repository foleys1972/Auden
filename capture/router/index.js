#!/usr/bin/env node
'use strict';
/**
 * Recording Router node (spec Part 9). Point SBCs (SIPREC SRS IP group) and CUCM (recording trunk route list)
 * at two or more routers; they place each new call on a logger chosen by the controller's placement view.
 *
 *   node router/index.js [--config router/router.json]
 *
 * A separate component from the loggers: its own folder, image and service, sharing only common/ (SIP parsing,
 * console client, address and Cisco-leg helpers). Run routers on their own servers, not on logger hosts, so a
 * logger host failure or maintenance never takes the recording entry point down with it.
 *
 * router.json:
 *   { "consoleUrl": "http://127.0.0.1:3040", "token": "rec_…",   // register with role "router" in the console
 *     "sipIp": "0.0.0.0", "sipPort": 5060, "advertiseIp": "10.20.30.41" }
 * Optional SIP over TLS: "tlsPort": 5061, "tlsCert", "tlsKey" (PEM); "loggerTlsPort": 5061 to reach loggers over TLS;
 * "tlsCa" (PEM) to check the certificates of loggers and sources.
 * A local drain.flag next to router.json drains the router (keepalives answer 503) even with no console.
 */
const fs = require('fs');
const path = require('path');
const { createLogger } = require('../common/logging');
const { ConsoleClient } = require('../common/console-client');
const { Router } = require('./lib/router');

const VERSION = '0.1.0';

// live calls come first on a shared server: above-normal priority (the console's processing runs below normal)
try { require('os').setPriority(require('os').constants.priority.PRIORITY_ABOVE_NORMAL); } catch { /* not allowed: normal */ }
const STARTED = new Date().toISOString();
const { log, events } = createLogger(); // stdout as before, plus a copy for the console (node events)
const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : d; };

async function main() {
  const cfgPath = path.resolve(arg('config', path.join(__dirname, 'router.json')));
  const local = JSON.parse(fs.readFileSync(cfgPath, 'utf8').replace(/^﻿/, ''));
  if (!local.consoleUrl || !local.token) throw new Error('router.json needs consoleUrl and token');
  const dir = path.dirname(cfgPath);
  const client = new ConsoleClient(local);
  client.attachEvents(events);
  const router = new Router({
    cfg: {
      sipIp: local.sipIp || '0.0.0.0', sipPort: local.sipPort || 5060, advertiseIp: local.advertiseIp || '127.0.0.1',
      // SIP over TLS: sources → router on tlsPort; router → loggers on loggerTlsPort (their tlsPort); tlsCa checks certificates
      tlsPort: local.tlsPort || 0, loggerTlsPort: local.loggerTlsPort || 0,
      tlsCert: local.tlsCert ? path.resolve(dir, local.tlsCert) : null, tlsKey: local.tlsKey ? path.resolve(dir, local.tlsKey) : null,
      tlsCa: local.tlsCa ? path.resolve(dir, local.tlsCa) : null,
      cacheFile: path.join(dir, `.placement-${path.basename(cfgPath, '.json')}.json`),
    },
    client, log,
  });
  await router.start();

  const drainFlag = path.join(dir, 'drain.flag');
  let consoleMode = 'active';
  const beat = async () => {
    try {
      const r = await client.heartbeat({
        version: VERSION, sourceAdmissionProtocol: 1, activeCalls: 0, spoolSessions: 0, placedCalls: router.stats.placed, sipListening: router.listening,
        // counters since the router started: the console alerts when calls could not be placed on any logger
        noLogger: router.stats.noLogger, refused: router.stats.refused, overflow: router.stats.overflow || 0, startedAt: STARTED,
        // mid-call failover: calls moved off failed loggers, and calls that could not be moved
        callsMoved: router.failover.stats.moved, callsNotMoved: router.failover.stats.notMoved, failovers: router.failover.stats.failovers,
        // planned maintenance: calls moved off loggers being drained, and calls that had to finish where they were
        callsHandedOver: router.failover.stats.handedOver, callsNotHandedOver: router.failover.stats.notHandedOver,
        sipAddress: `${router.cfg.advertiseIp}:${router.cfg.sipPort}`, actualMode: router.mode,
        vrcListening: router.vrc ? router.vrc.listening : undefined,
      });
      if (r && r.mode) consoleMode = r.mode;
    } catch (err) {
      log.warn({ err: err.message }, 'heartbeat failed — routing with the cached placement view');
    }
    const want = fs.existsSync(drainFlag) ? 'maintenance' : consoleMode;
    if (want !== router.mode) {
      log.warn({ from: router.mode, to: want }, want === 'active' ? 'router back in service' : 'router draining — SIP keepalives answer 503, and IPTrade control sessions are closed so turrets use the other router');
      router.mode = want === 'active' ? 'active' : want;
      router.vrc.mode = router.mode;
    }
  };
  await beat();
  setInterval(beat, 5000);
  const stop = () => { router.stop(); process.exit(0); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main().catch((err) => { log.error({ err: err.message }, 'router failed to start'); process.exit(1); });
