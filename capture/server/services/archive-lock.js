'use strict';
/**
 * Keeps each recording's files in a WORM store (S3 Object Lock) locked as the database says they should be:
 * COMPLIANCE retention until the recording's retention date, and a legal hold while any active hold covers it.
 *
 * Files are uploaded unlocked and locked here once the recording is committed, so a failed archive attempt can
 * still remove what it wrote. The job compares what the store was last told (archive_lock_until / _hold) with the
 * database and fixes any difference, so a lock that failed, a chat that gained files, or a legal hold placed or
 * released all reach the store without the code that changed them knowing about it.
 */
const { db } = require('../db');
const store = require('./archive-store');
const contention = require('../../common/contention');

const BATCH = 200;
const EVERY_MS = 30000;

const DUE = `r.archive_store <> 'local' AND r.status = 'archived' AND (
  r.archive_lock_until IS DISTINCT FROM r.retention_until
  OR r.archive_lock_hold IS DISTINCT FROM EXISTS (
    SELECT 1 FROM legal_hold_items i JOIN legal_holds h ON h.id = i.hold_id WHERE i.recording_id = r.id AND h.status = 'active'))`;

let running = null;
let again = false;

/** One pass. @returns {Promise<{locked:number, failed:number}>} */
async function runOnce(log, { backoff = true } = {}) {
  let locked = 0;
  let failed = 0;
  for (;;) {
    if (backoff) await contention.waitForRoom(); // capture first
    const { rows } = await db().query(
      `SELECT r.id, r.uuid, r.archive_key, r.archive_store, r.retention_until,
         EXISTS (SELECT 1 FROM legal_hold_items i JOIN legal_holds h ON h.id = i.hold_id WHERE i.recording_id = r.id AND h.status = 'active') AS held
       FROM recordings r WHERE ${DUE} ORDER BY r.id LIMIT ${BATCH}`,
    );
    if (!rows.length) break;
    let progress = 0;
    for (const r of rows) {
      try {
        const out = await store.lock(r.archive_key, { until: r.retention_until, hold: r.held, store: r.archive_store });
        await db().query('UPDATE recordings SET archive_lock_until = $2, archive_lock_hold = $3 WHERE id = $1', [r.id, r.retention_until, r.held]);
        locked++;
        progress++;
        if (log && log.debug) log.debug({ uuid: r.uuid, files: out.files, until: r.retention_until, hold: r.held }, 'archive lock applied');
      } catch (err) {
        failed++;
        if (log) log.warn({ uuid: r.uuid, store: r.archive_store, err: err.message }, 'archive lock could not be applied — will retry');
      }
    }
    if (!progress || rows.length < BATCH) break; // all failing (store down): wait for the next pass
  }
  return { locked, failed };
}

/** Run a pass now (after a recording is archived or a hold changes); passes never overlap. */
function kick(log) {
  if (running) { again = true; return running; }
  running = (async () => {
    try {
      do { again = false; await runOnce(log); } while (again);
    } catch (err) {
      if (log) log.error({ err: err.message }, 'archive lock pass failed');
    } finally {
      running = null;
    }
  })();
  return running;
}

/** Recordings whose store has not yet been told their lock (shown on the dashboard / alerts). */
async function pending() {
  const { rows: [r] } = await db().query(`SELECT COUNT(*)::int AS n, MIN(r.archived_at) AS oldest FROM recordings r WHERE ${DUE}`);
  return r;
}

function start(log) {
  const t = setInterval(() => {
    kick(log);
    try { store.sweepCache(); } catch { /* best effort */ }
  }, EVERY_MS);
  t.unref();
  kick(log);
}

module.exports = { runOnce, kick, pending, start };
