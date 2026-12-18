'use strict';
/**
 * Node logging for loggers, routers and import servers.
 *
 * pino writes JSON lines to stdout as before (the service host rotates them into node.log). A copy of every
 * entry at or above the capture level (warnings and errors by default, everything at "info") is kept in a
 * bounded buffer, and the console client sends it with each heartbeat. The console stores it as node events,
 * so the whole estate's problems can be searched and alerted on in one place. If the console can't be
 * reached the buffer keeps the most recent entries; older ones are counted as dropped.
 */
const { Writable } = require('stream');
const pino = require('pino');

const NAMES = { 10: 'debug', 20: 'debug', 30: 'info', 40: 'warn', 50: 'error', 60: 'fatal' };
const RANK = { debug: 20, info: 30, warn: 40, error: 50, fatal: 60 };
const STANDARD = new Set(['level', 'time', 'msg', 'pid', 'hostname', 'v', 'name']);

class EventBuffer {
  constructor(max = 2000) {
    this.max = max;
    this.items = [];
    this.dropped = 0;
    this.rank = RANK.warn;
  }

  /** Capture level set by the console ('warn' or 'info'). */
  setLevel(level) { if (RANK[level]) this.rank = RANK[level]; }

  push(e) {
    this.items.push(e);
    if (this.items.length > this.max) {
      const over = this.items.length - this.max;
      this.items.splice(0, over);
      this.dropped += over;
    }
  }

  /** Takes up to n entries to send; give them back with putBack() if sending fails. */
  take(n) { return this.items.splice(0, n); }

  putBack(list) {
    if (!list || !list.length) return;
    this.items.unshift(...list);
    if (this.items.length > this.max) {
      const over = this.items.length - this.max;
      this.items.splice(0, over);
      this.dropped += over;
    }
  }

  /** Dropped count since the last call (sent with the heartbeat so the console can show the gap). */
  takeDropped() { const d = this.dropped; this.dropped = 0; return d; }
}

/** Turns one pino JSON line into a node event, or null if it is below the capture level. */
function toEvent(line, rank) {
  let j;
  try { j = JSON.parse(line); } catch { return null; }
  if (!j || typeof j.level !== 'number' || j.level < rank) return null;
  const details = {};
  for (const [k, v] of Object.entries(j)) if (!STANDARD.has(k)) details[k] = v;
  let d = JSON.stringify(details);
  if (d.length > 4000) d = JSON.stringify({ truncated: true, preview: d.slice(0, 3900) });
  const callId = j.callId || j.call_id || null;
  return {
    at: new Date(typeof j.time === 'number' ? j.time : Date.now()).toISOString(),
    level: NAMES[j.level] || 'info',
    message: String(j.msg || '').slice(0, 500),
    callId: callId ? String(callId).slice(0, 300) : null,
    session: j.session ? String(j.session).slice(0, 100) : null,
    details: JSON.parse(d),
  };
}

/**
 * @returns {{log: import('pino').Logger, events: EventBuffer}}
 */
function createLogger({ level } = {}) {
  const events = new EventBuffer();
  let partial = '';
  const tee = new Writable({
    write(chunk, enc, cb) {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      process.stdout.write(text);
      try {
        const lines = (partial + text).split('\n');
        partial = lines.pop();
        for (const line of lines) {
          if (!line) continue;
          const e = toEvent(line, events.rank);
          if (e) events.push(e);
        }
      } catch { /* capture must never break logging */ }
      cb();
    },
  });
  const log = pino({ level: level || process.env.LOG_LEVEL || 'info' }, tee);
  return { log, events };
}

module.exports = { createLogger, EventBuffer, toEvent };
