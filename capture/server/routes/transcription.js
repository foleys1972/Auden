'use strict';
/**
 * The archive and transcription process, so an operator can see work moving.
 * Mounted at /api/transcription.
 */
const express = require('express');
const { db } = require('../db');
const { wrap } = require('../http');

const CALL = `q.id, q.state, q.stage, q.received_at, q.done_at, q.recording_id, q.last_error,
  q.transcriber_id IS NOT NULL AS claimed,
  q.payload->'args'->>'localParty' AS local_party,
  q.payload->'args'->>'remoteParty' AS remote_party,
  COALESCE(q.payload->'args'->>'startTime', q.received_at::text) AS start_time,
  rec.name AS logger_name,
  t.name AS transcriber_name`;

module.exports = function transcriptionRoutes() {
  const r = express.Router();

  r.use((req, res, next) => (req.access && (req.access.has('recordings.search') || req.access.has('monitoring.view'))
    ? next()
    : res.status(403).json({ error: 'You do not have permission to do this' })));

  r.get('/', wrap(async (req, res) => {
    const [servers, counts, archived, nowRows, recent] = await Promise.all([
      db().query(
        `SELECT id, name, enabled, mode, last_seen_at, status
         FROM recorders WHERE role IN ('oversight', 'transcriber') ORDER BY name`,
      ),
      db().query(
        `SELECT
           COUNT(*) FILTER (WHERE state = 'queued')::int AS queued,
           COUNT(*) FILTER (WHERE state = 'processing')::int AS archiving,
           COUNT(*) FILTER (WHERE state = 'awaiting_transcript' AND transcriber_id IS NULL)::int AS waiting_transcript,
           COUNT(*) FILTER (WHERE state = 'awaiting_transcript' AND transcriber_id IS NOT NULL)::int AS transcribing,
           COUNT(*) FILTER (WHERE state = 'failed')::int AS failed,
           COUNT(*) FILTER (WHERE state = 'done' AND done_at >= now() - interval '10 minutes')::int AS finished_10m,
           MIN(received_at) FILTER (WHERE state IN ('queued', 'processing')) AS oldest_queue,
           MIN(received_at) FILTER (WHERE state = 'awaiting_transcript') AS oldest_transcript,
           COUNT(*) FILTER (WHERE received_at >= now() - interval '1 hour')::int AS hour_total,
           COUNT(*) FILTER (WHERE received_at >= now() - interval '1 hour' AND state = 'queued')::int AS hour_queued,
           COUNT(*) FILTER (WHERE received_at >= now() - interval '1 hour' AND state = 'processing')::int AS hour_archiving,
           COUNT(*) FILTER (WHERE received_at >= now() - interval '1 hour' AND state = 'awaiting_transcript' AND transcriber_id IS NULL)::int AS hour_waiting,
           COUNT(*) FILTER (WHERE received_at >= now() - interval '1 hour' AND state = 'awaiting_transcript' AND transcriber_id IS NOT NULL)::int AS hour_transcribing,
           COUNT(*) FILTER (WHERE received_at >= now() - interval '1 hour' AND state = 'done')::int AS hour_done
         FROM ingest_queue`,
      ),
      db().query(`SELECT COUNT(*)::int AS n FROM recordings WHERE archived_at >= now() - interval '10 minutes'`),
      db().query(
        `SELECT ${CALL},
                (SELECT COUNT(*)::int FROM transcript_segments s WHERE s.recording_id = q.recording_id) AS lines
         FROM ingest_queue q
         JOIN recorders rec ON rec.id = q.recorder_id
         LEFT JOIN recorders t ON t.id = q.transcriber_id
         WHERE q.state = 'processing'
            OR (q.state = 'awaiting_transcript' AND q.transcriber_id IS NOT NULL)
         ORDER BY q.received_at
         LIMIT 20`,
      ),
      db().query(
        `SELECT ${CALL},
                (SELECT COUNT(*)::int FROM transcript_segments s WHERE s.recording_id = q.recording_id) AS lines
         FROM ingest_queue q
         JOIN recorders rec ON rec.id = q.recorder_id
         LEFT JOIN recorders t ON t.id = q.transcriber_id
         WHERE q.state = 'done' AND q.done_at >= now() - interval '30 minutes'
         ORDER BY q.done_at DESC
         LIMIT 20`,
      ),
    ]);
    const c = counts.rows[0];
    const now = Date.now();
    const call = (row) => ({
      id: Number(row.id),
      state: row.state,
      stage: row.stage,
      receivedAt: row.received_at,
      doneAt: row.done_at,
      startTime: row.start_time,
      recordingId: row.recording_id ? Number(row.recording_id) : null,
      localParty: row.local_party,
      remoteParty: row.remote_party,
      loggerName: row.logger_name,
      transcriberName: row.transcriber_name,
      claimed: row.claimed,
      lines: row.lines,
      error: row.last_error,
    });
    res.json({
      flow: {
        queued: c.queued,
        archiving: c.archiving,
        waitingTranscript: c.waiting_transcript,
        transcribing: c.transcribing,
        failed: c.failed,
        oldestQueue: c.oldest_queue,
        oldestTranscript: c.oldest_transcript,
        archived10m: archived.rows[0].n,
        finished10m: c.finished_10m,
        lastHour: {
          total: c.hour_total,
          queued: c.hour_queued,
          archiving: c.hour_archiving,
          waitingTranscript: c.hour_waiting,
          transcribing: c.hour_transcribing,
          done: c.hour_done,
        },
      },
      servers: servers.rows.map((s) => ({
        id: Number(s.id), name: s.name, enabled: s.enabled, mode: s.mode, lastSeenAt: s.last_seen_at,
        online: !!s.last_seen_at && now - new Date(s.last_seen_at).getTime() < 60000,
        activeCalls: Number((s.status || {}).activeCalls) || 0,
        detail: (s.status || {}).sipListening || null,
      })),
      now: nowRows.rows.map(call),
      recent: recent.rows.map(call),
    });
  }));

  return r;
};
