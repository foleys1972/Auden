#!/usr/bin/env node
'use strict';
/**
 * TEST SYSTEMS ONLY: deletes recordings older than a given age completely — archive files, the recording, its
 * streams, participants, transcript, reviews, chat text, enrichments, and the source/CDR call records matched to
 * it (left behind, those would show as "calls not recorded" on the Completeness page).
 *
 * Unlike retention purging (which keeps a tombstone row and one audit entry per recording, as a real deployment
 * must), nothing of the recordings is kept. One audit entry records how many were deleted and from when.
 * Recordings under an active legal hold are never deleted.
 *
 *   node scripts/delete-old-recordings.js                 what would be deleted (older than 24 hours), nothing changed
 *   node scripts/delete-old-recordings.js --yes           delete them
 *   node scripts/delete-old-recordings.js --hours 6 --yes
 *
 * Runs against the console's database and archive (server/config), the console can keep running. Refuses to run
 * unless config/local.json marks this server as a test system: "console": { "testSystem": "<this host name>" }.
 */
process.env.TZ = 'UTC';
const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
const arg = (n) => process.argv.indexOf(`--${n}`);
const HOURS = arg('hours') >= 0 ? Number(process.argv[arg('hours') + 1]) : 24;
const YES = arg('yes') >= 0;
const BATCH = 200;

if (!(HOURS > 0)) { console.error('--hours must be a number above 0'); process.exit(2); }

const quiet = { info() {}, warn() {}, error() {}, debug() {}, child() { return quiet; } };
const { open, db, tx, close } = require(path.join(ROOT, 'server/db'));
const store = require(path.join(ROOT, 'server/services/archive-store'));
const audit = require(path.join(ROOT, 'server/services/audit'));
const recordings = require(path.join(ROOT, 'server/services/recordings'));
const settings = require(path.join(ROOT, 'server/services/settings'));

if (!settings.testSystem()) {
  const st = require(path.join(ROOT, 'server/test-system')).status();
  console.error('Refused: this is not marked as a test system. Recordings on a live system are deleted only by retention.\n' +
    (st.problem || `On a test system add  "console": { "testSystem": "${require('os').hostname()}" }  to config/local.json.`));
  process.exit(3);
}

// a recording in a WORM store (S3 Object Lock) cannot be deleted before its retention date: it waits until then
const OLD = `r.start_time < now() - ($1 || ' hours')::interval
  AND (r.archive_store = 'local' OR r.retention_until <= now())
  AND NOT EXISTS (SELECT 1 FROM legal_hold_items i JOIN legal_holds h ON h.id = i.hold_id
                  WHERE i.recording_id = r.id AND h.status = 'active')`;

const mb = (b) => `${(Number(b || 0) / 1048576).toFixed(0)} MB`;

(async () => {
  await open(quiet);
  const { rows: [sum] } = await db().query(
    `SELECT COUNT(*)::int AS n, COALESCE(SUM(archive_bytes), 0)::bigint AS bytes, MIN(start_time) AS oldest, MAX(start_time) AS newest
     FROM recordings r WHERE ${OLD}`, [String(HOURS)],
  );
  const { rows: [held] } = await db().query(
    `SELECT COUNT(*)::int AS n FROM recordings r WHERE r.start_time < now() - ($1 || ' hours')::interval
     AND EXISTS (SELECT 1 FROM legal_hold_items i JOIN legal_holds h ON h.id = i.hold_id WHERE i.recording_id = r.id AND h.status = 'active')`, [String(HOURS)],
  );
  console.log(`Recordings older than ${HOURS} h: ${sum.n} (${mb(sum.bytes)})${sum.n ? `, ${sum.oldest.toISOString()} to ${sum.newest.toISOString()}` : ''}`);
  if (held.n) console.log(`Kept: ${held.n} under an active legal hold`);
  if (!sum.n) { await close(); return; }
  if (!YES) { console.log('\nNothing deleted. Run again with --yes to delete them.'); await close(); return; }

  let deleted = 0;
  let bytes = 0;
  const fileErrors = [];
  for (;;) {
    // one batch per transaction: the console keeps working between them
    const batch = await tx(async (c) => {
      const { rows } = await c.query(
        `SELECT r.id, r.uuid, r.archive_key, r.archive_bytes, r.archive_store FROM recordings r WHERE ${OLD} ORDER BY r.id LIMIT ${BATCH} FOR UPDATE SKIP LOCKED`, [String(HOURS)],
      );
      if (!rows.length) return rows;
      const ids = rows.map((r) => r.id);
      const sources = (await c.query('SELECT id FROM source_calls WHERE recording_id = ANY($1)', [ids])).rows.map((r) => r.id);
      await c.query('DELETE FROM recording_enrichments WHERE recording_id = ANY($1) OR source_call_id = ANY($2)', [ids, sources]);
      for (const t of ['transcript_segments', 'recording_reviews', 'recording_participants', 'recording_streams', 'chat_messages', 'legal_hold_items', 'ingest_sessions']) {
        await c.query(`DELETE FROM ${t} WHERE recording_id = ANY($1)`, [ids]);
      }
      await c.query('DELETE FROM source_calls WHERE id = ANY($1)', [sources]);
      await c.query('DELETE FROM ingest_queue WHERE recording_id = ANY($1)', [ids]);
      await c.query('DELETE FROM recordings WHERE id = ANY($1)', [ids]);
      return rows;
    });
    if (!batch.length) break;
    // the files go once the rows are gone (a file that cannot be removed is reported, the recording is already gone)
    for (const r of batch) {
      try { if (r.archive_key) await store.removeTree(r.archive_key, { store: r.archive_store }); } catch (err) { fileErrors.push(`${r.archive_key}: ${err.message}`); }
      try { recordings.dropReplayCache(r.uuid); } catch { /* not cached */ }
      bytes += Number(r.archive_bytes || 0);
    }
    deleted += batch.length;
    process.stdout.write(`\rDeleted ${deleted} of ${sum.n} (${mb(bytes)})`);
  }
  console.log('');
  await audit.record({
    user: null, ip: null, action: 'recordings.test_data_deleted', targetType: 'system', targetId: 'recordings',
    details: { olderThanHours: HOURS, deleted, bytes, oldest: sum.oldest, newest: sum.newest, keptOnHold: held.n, fileErrors: fileErrors.length, tool: 'scripts/delete-old-recordings.js' },
  });
  if (fileErrors.length) { console.log(`${fileErrors.length} archive folder(s) could not be removed:`); for (const e of fileErrors.slice(0, 10)) console.log(`  ${e}`); }
  console.log(`Done: ${deleted} recordings deleted, ${mb(bytes)} freed.`);
  await close();
})().catch(async (err) => { console.error(`Failed: ${err.message}`); try { await close(); } catch { /* closed */ } process.exit(1); });
