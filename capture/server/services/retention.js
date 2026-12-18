'use strict';
/**
 * Retention: recordings past retention_until with no active legal hold are purged —
 * audio removed from the archive, row kept as a tombstone, one audit entry per recording.
 */
const { db, tx } = require('../db');
const store = require('./archive-store');
const audit = require('./audit');
const recordings = require('./recordings');

const DUE = `r.status = 'archived' AND r.retention_until < $1
  AND NOT EXISTS (SELECT 1 FROM legal_hold_items i JOIN legal_holds h ON h.id = i.hold_id
                  WHERE i.recording_id = r.id AND h.status = 'active')`;

async function due(before = new Date(), limit = 500) {
  const { rows } = await db().query(
    `SELECT r.id, r.uuid, r.start_time, r.retention_until, r.archive_bytes, o.name AS org_unit_name, l.name AS line_name
     FROM recordings r JOIN org_units o ON o.id = r.org_unit_id LEFT JOIN lines l ON l.id = r.line_id
     WHERE ${DUE} ORDER BY r.retention_until LIMIT ${Number(limit)}`, [before.toISOString()],
  );
  return rows;
}

async function heldPastRetention() {
  const { rows: [r] } = await db().query(
    `SELECT COUNT(*)::int AS n FROM recordings r WHERE r.status = 'archived' AND r.retention_until < now()
     AND EXISTS (SELECT 1 FROM legal_hold_items i JOIN legal_holds h ON h.id = i.hold_id
                 WHERE i.recording_id = r.id AND h.status = 'active')`,
  );
  return r.n;
}

/** @returns {{purged:number, bytes:number, failed:Array}} */
async function purge({ user = null, ip = null, limit = 500 } = {}) {
  const list = await due(new Date(), limit);
  let purged = 0;
  let bytes = 0;
  const failed = [];
  for (const rec of list) {
    let removed = false; // the files are gone: from here a failure can only be the COMMIT
    try {
      await tx(async (c) => {
        // re-check under lock: a hold may have been placed since the list was read
        const { rows } = await c.query(`SELECT r.id, r.archive_key, r.archive_store FROM recordings r WHERE r.id = $2 AND ${DUE} FOR UPDATE`, [new Date().toISOString(), rec.id]);
        if (!rows[0]) return;
        await c.query("UPDATE recordings SET status = 'purged', purged_at = now() WHERE id = $1", [rec.id]);
        // chat text lives in the database too: the purge removes it with the files (the record stays as a tombstone)
        await c.query("UPDATE chat_messages SET body = '', attachments = '[]'::jsonb WHERE recording_id = $1", [rec.id]);
        await c.query('SELECT refresh_recording_search($1)', [rec.id]);
        await audit.record({
          user, ip, action: 'recording.purged', targetType: 'recording', targetId: rec.uuid,
          details: { retentionUntil: rec.retention_until, archiveKey: rows[0].archive_key, bytes: rec.archive_bytes },
        }, c);
        // Same transaction as the row above. A separate connection would wait forever on the audit-chain lock this
        // transaction already holds, and sign-in (which writes the same chain) would stop.
        await audit.record({
          user, ip, action: 'recording.purge-removing-files', targetType: 'recording', targetId: rec.uuid,
          details: { archiveKey: rows[0].archive_key },
        }, c);
        // last: if this throws (a WORM store still holding the files) the transaction rolls back and it is tried again later.
        // Removing a tree that is already gone succeeds, so the retry after a failed COMMIT just finishes the job.
        await store.removeTree(rows[0].archive_key, { store: rows[0].archive_store });
        removed = true;
      });
      recordings.dropReplayCache(rec.uuid);
      purged++;
      bytes += Number(rec.archive_bytes || 0);
    } catch (err) {
      failed.push({
        uuid: rec.uuid,
        error: removed
          ? `files were removed but the database update failed (${err.message}); the recording is still marked archived and the next purge will finish it`
          : err.message,
        filesRemoved: removed,
      });
    }
  }
  return { purged, bytes, failed };
}

module.exports = { due, heldPastRetention, purge };
