'use strict';
/**
 * Is this server busy? Capturing calls comes first. Background work (decoding, uploading, processing) asks before
 * each piece and, while the server is short of CPU or this process is running late, waits with a growing back-off
 * (0.25 s doubling to 8 s), then catches up at full speed once it is quiet.
 *
 * Two kinds of busy:
 *   - capture at risk: this process's event loop ran LAG_BUSY_MS late (p99 over the last second), or a registered
 *     pressure check says so (a logger: calls being set up). Background work backs off for up to MAX_WAIT_MS.
 *   - CPU busy: all cores together at least CPU_BUSY % used (whoever uses them). Background work goes one at a
 *     time after a short back-off (up to CPU_WAIT_MS): it runs below normal priority, so the OS already gives
 *     loggers and routers the CPU first, and a server kept busy by other software must not stop it for good.
 *
 * After the longest wait one piece goes ahead anyway: recordings must leave the spool before its disk fills.
 */
const os = require('os');
const { monitorEventLoopDelay } = require('perf_hooks');

const CPU_BUSY = 90;
const LAG_BUSY_MS = 100;
const SAMPLE_MS = 1000;
const FIRST_WAIT_MS = 250;
const LONGEST_WAIT_MS = 8000;
const MAX_WAIT_MS = 60000;
const CPU_WAIT_MS = 3000;

const state = { cpuPct: 0, lagMs: 0, waits: 0, waitedMs: 0, forced: 0 };
const pressures = [];
let started = false;
let prev = null;
let hist = null;

function cpuTimes() {
  let idle = 0;
  let total = 0;
  for (const c of os.cpus()) { for (const v of Object.values(c.times)) total += v; idle += c.times.idle; }
  return { idle, total };
}

function start() {
  if (started) return;
  started = true;
  prev = cpuTimes();
  hist = monitorEventLoopDelay({ resolution: 20 });
  hist.enable();
  setInterval(() => {
    const now = cpuTimes();
    const dt = now.total - prev.total;
    if (dt > 0) state.cpuPct = Math.round(100 * (1 - (now.idle - prev.idle) / dt));
    prev = now;
    state.lagMs = Math.round(hist.percentile(99) / 1e6);
    hist.reset();
  }, SAMPLE_MS).unref();
}

/** Registers a check that, when it returns true, holds background work back (e.g. calls being set up). */
function addPressure(fn) { start(); pressures.push(fn); }

/** Why capture is at risk (this process running late, calls being set up), or null. */
function captureReason() {
  start();
  if (state.lagMs >= LAG_BUSY_MS) return `running ${state.lagMs} ms late`;
  for (const p of pressures) { try { const r = p(); if (r) return typeof r === 'string' ? r : 'live call work'; } catch { /* ignore */ } }
  return null;
}
/** Why the server is busy (capture at risk, or the CPU), or null. */
function busyReason() {
  const r = captureReason();
  if (r) return r;
  return state.cpuPct >= CPU_BUSY ? `CPU ${state.cpuPct}%` : null;
}
const busy = () => busyReason() !== null;

/** Waits, backing off, until the server is not busy (or MAX_WAIT_MS has passed). */
async function waitForRoom(maxWaitMs = MAX_WAIT_MS) {
  if (!busy()) return 0;
  const t0 = Date.now();
  let wait = FIRST_WAIT_MS;
  state.waits++;
  while (busy()) {
    const limit = captureReason() ? maxWaitMs : Math.min(maxWaitMs, CPU_WAIT_MS);
    if (Date.now() - t0 >= limit) { if (limit === maxWaitMs) state.forced++; break; }
    await new Promise((r) => setTimeout(r, wait));
    wait = Math.min(wait * 2, LONGEST_WAIT_MS);
  }
  const waited = Date.now() - t0;
  state.waitedMs += waited;
  return waited;
}

/** For heartbeats: how busy the server is and how much background work has waited. */
const snapshot = () => ({ ...state, busy: busyReason() });

module.exports = { start, addPressure, busy, busyReason, captureReason, waitForRoom, snapshot, CPU_BUSY, LAG_BUSY_MS, MAX_WAIT_MS };
