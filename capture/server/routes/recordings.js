'use strict';
const path = require('path');
const express = require('express');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { db } = require('../db');
const { need } = require('../auth');
const audit = require('../services/audit');
const settings = require('../services/settings');
const recordings = require('../services/recordings');
const store = require('../services/archive-store');
const csv = require('../services/csv');
const { wrap, HttpError, actor, id, str } = require('../http');

// replay links are short-lived and bound to user + recording, so seeking (many range requests) isn't re-audited
const replaySecret = crypto.randomBytes(32);

async function load(req) {
  const rec = await recordings.get(req.access, id(req.params.id));
  if (!rec) throw new HttpError(404, 'Recording not found');
  return rec;
}

/** Rights are per org unit: check the permission for this recording's unit. */
function require_(req, rec, perm, what) {
  if (!req.access.can(perm, rec.org_unit_id)) throw new HttpError(403, `You do not have permission to ${what} recordings in ${rec.org_unit_name}`);
}

/**
 * The whole call to play or download when a recording is one part of a call moved between loggers: only when the
 * user holds the right on every part (otherwise this part alone), and not when one part is asked for (?part=1).
 */
function wholeCall(req, rec, right) {
  if (!rec.call || req.query.part === '1') return null;
  if (rec.call.hidden > 0 || !rec.call.parts.every((p) => req.access.can(right, p.org_unit_id))) return null;
  return rec.call;
}

const EXPORT_PAGE = 2000;
const EXPORT_MAX = 50000;
const secs = (ms) => (ms === null || ms === undefined ? '' : Math.round(Number(ms) / 1000));
/** Columns of the search results CSV: times in UTC (ISO 8601), plus the clock the call was recorded in. */
const SEARCH_COLUMNS = [
  { label: 'Recording id', value: (r) => r.id },
  { label: 'UUID', value: (r) => r.uuid },
  { label: 'Start (UTC)', value: (r) => r.start_time },
  { label: 'End (UTC)', value: (r) => r.end_time },
  { label: 'Start (recorded local)', value: (r) => r.recorded_local_start },
  { label: 'Time zone', value: (r) => r.time_zone },
  { label: 'Duration (s)', value: (r) => (r.media_type === 'chat' ? '' : secs(r.duration_ms)) },
  { label: 'Type', value: (r) => r.media_type },
  { label: 'Messages', value: (r) => (r.media_type === 'chat' ? r.message_count : '') },
  { label: 'Direction', value: (r) => r.direction },
  { label: 'Trader', value: (r) => r.trader_name },
  { label: 'Local party', value: (r) => r.local_party },
  { label: 'Line', value: (r) => r.line_name || r.subject },
  { label: 'Line type', value: (r) => r.line_type },
  { label: 'CLI', value: (r) => r.cli },
  { label: 'Dialled', value: (r) => r.dialled },
  { label: 'Counterparty', value: (r) => r.counterparty || r.remote_party },
  { label: 'Remote party', value: (r) => r.remote_party },
  { label: 'Channel', value: (r) => r.channel },
  { label: 'Source', value: (r) => r.integration_name },
  { label: 'Call reference', value: (r) => r.call_ref },
  { label: 'BT user', value: (r) => r.bt_user },
  { label: 'BT turret', value: (r) => r.bt_turret },
  { label: 'Org unit', value: (r) => r.org_unit_name },
  { label: 'Logger', value: (r) => r.recorder_name },
  { label: 'Router', value: (r) => r.router_name },
  { label: 'Parts', value: (r) => r.parts },
  { label: 'Status', value: (r) => r.status },
  { label: 'Metadata', value: (r) => r.metadata_status },
  { label: 'Integrity', value: (r) => r.integrity_status },
  { label: 'Quality', value: (r) => r.quality_flag },
  { label: 'Ended', value: (r) => r.end_reason_text || r.end_reason },
  { label: 'Retention until', value: (r) => r.retention_until },
  { label: 'On legal hold', value: (r) => (r.active_holds > 0 ? 'yes' : 'no') },
  { label: 'Reviewed by me', value: (r) => (r.reviewed_by_me ? 'yes' : 'no') },
];

module.exports = function recordingRoutes() {
  const r = express.Router();

  // recorders and sources for the search filters — only those that captured recordings this user can search
  r.get('/sources', need('recordings.search'), wrap(async (req, res) => {
    res.json(await recordings.sources(req.access));
  }));

  r.get('/', need('recordings.search'), wrap(async (req, res) => {
    const out = await recordings.search(req.user, req.access, req.query);
    if (req.query.q) {
      await audit.record({ ...actor(req), action: 'recording.search', details: { query: req.query.q, ...(req.query.qIn === 'content' ? { in: 'transcripts and chats' } : {}), results: out.total } });
    }
    res.json(out);
  }));

  // the search results as CSV (the same filters as the search page, every page up to EXPORT_MAX rows); audited with
  // the filters and row count, before the first row is sent. Before /:id so the name is not read as an id.
  r.get('/export.csv', need('recordings.search'), wrap(async (req, res) => {
    const { page: _p, pageSize: _s, play: _play, ...f } = req.query;
    if (!recordings.hasSearchFilter(f)) throw new HttpError(400, 'Apply a search or filter before exporting recordings');
    if (!f.to) f.to = new Date().toISOString(); // the result set stays fixed while it is read
    const first = await recordings.search(req.user, req.access, { ...f, page: 1, pageSize: EXPORT_PAGE }, { maxPageSize: EXPORT_PAGE });
    const total = Math.min(first.total, EXPORT_MAX);
    await audit.record({ ...actor(req), action: 'recording.search-exported',
      details: { filters: f, rows: total, matched: first.total, truncated: first.total > EXPORT_MAX } });
    csv.start(res, `recordings-${csv.stamp()}.csv`, SEARCH_COLUMNS);
    let sent = 0;
    let out = first;
    for (let page = 1; ; page++) {
      const list = out.rows.slice(0, total - sent);
      if (!(await csv.rows(res, SEARCH_COLUMNS, list))) return; // the browser went away
      sent += list.length;
      if (sent >= total || out.rows.length < EXPORT_PAGE) break;
      out = await recordings.search(req.user, req.access, { ...f, page: page + 1, pageSize: EXPORT_PAGE }, { maxPageSize: EXPORT_PAGE });
    }
    if (first.total > EXPORT_MAX) res.write(csv.line([`Only the first ${EXPORT_MAX.toLocaleString('en-GB')} of ${first.total.toLocaleString('en-GB')} results are included. Narrow the search to export the rest.`]));
    res.end();
  }));

  // the user's own saved searches (search page filters, kept as the query string); before /:id so the name is not read as an id
  r.get('/saved-searches', need('recordings.search'), wrap(async (req, res) => {
    const { rows } = await db().query('SELECT id, name, params, created_at FROM saved_searches WHERE user_id = $1 ORDER BY lower(name)', [req.user.id]);
    res.json({ searches: rows });
  }));

  r.post('/saved-searches', need('recordings.search'), wrap(async (req, res) => {
    const name = str(req.body.name, 'name', { required: true, max: 80 });
    const params = new URLSearchParams(str(req.body.params, 'params', { required: true, max: 4000 }));
    for (const k of ['page', 'play']) params.delete(k); // where the user was, not what they searched for
    if (![...params.keys()].length) throw new HttpError(400, 'Nothing to save: set a search or filter first');
    const { rows: [row] } = await db().query(
      `INSERT INTO saved_searches (user_id, name, params) VALUES ($1, $2, $3)
       ON CONFLICT (user_id, name) DO UPDATE SET params = EXCLUDED.params, created_at = now()
       RETURNING id, name, params, created_at`, [req.user.id, name, params.toString()],
    );
    await audit.record({ ...actor(req), action: 'search.saved', targetType: 'saved_search', targetId: String(row.id), details: { name, params: row.params } });
    res.json(row);
  }));

  r.delete('/saved-searches/:sid', need('recordings.search'), wrap(async (req, res) => {
    const { rows: [row] } = await db().query('DELETE FROM saved_searches WHERE id = $1 AND user_id = $2 RETURNING name', [id(req.params.sid, 'sid'), req.user.id]);
    if (!row) throw new HttpError(404, 'Saved search not found');
    await audit.record({ ...actor(req), action: 'search.deleted', targetType: 'saved_search', targetId: req.params.sid, details: { name: row.name } });
    res.json({ ok: true });
  }));

  r.get('/:id', need('recordings.search'), wrap(async (req, res) => {
    const rec = await load(req);
    await audit.record({ ...actor(req), action: 'recording.viewed', targetType: 'recording', targetId: rec.uuid });
    if (!req.access.can('recordings.transcript', rec.org_unit_id)) { rec.transcript = []; if (rec.call) rec.call.transcript = []; }
    // chat content is read with the same right as listening to a call
    if (rec.media_type === 'chat') {
      if (!req.access.can('recordings.replay', rec.org_unit_id)) { rec.messages = []; rec.messages_hidden = true; }
      else await audit.record({ ...actor(req), action: 'recording.chat-read', targetType: 'recording', targetId: rec.uuid, details: { messages: rec.messages.length } });
    }
    res.json(rec);
  }));

  r.get('/:id/audit', need('audit.view'), wrap(async (req, res) => {
    const rec = await load(req);
    const { rows } = await db().query(
      "SELECT id, at, username, ip, action, details FROM audit_log WHERE target_type = 'recording' AND target_id = $1 ORDER BY id DESC LIMIT 500",
      [rec.uuid],
    );
    res.json({ entries: rows });
  }));

  r.post('/:id/replay', need('recordings.replay'), wrap(async (req, res) => {
    const rec = await load(req);
    require_(req, rec, 'recordings.replay', 'play');
    if (rec.status !== 'archived') throw new HttpError(410, `Recording is ${rec.status} and cannot be played`);
    if (!rec.streams.length) throw new HttpError(400, 'This record has no audio');
    // a call moved between loggers plays as one call (all its parts) unless one part is asked for (?part=1)
    const whole = wholeCall(req, rec, 'recordings.replay');
    for (const uuid of whole ? whole.parts.map((p) => p.uuid) : [rec.uuid]) {
      await audit.record({ ...actor(req), action: 'recording.replay', targetType: 'recording', targetId: uuid,
        ...(whole ? { details: { wholeCall: true, parts: whole.parts.map((p) => p.uuid), openedFrom: rec.uuid } } : {}) });
    }
    const t = jwt.sign({ rid: rec.id, sub: req.user.id, ...(whole ? { call: true } : {}) }, replaySecret, { expiresIn: '1h' });
    // a call archived as a mono mix can't be split into trader and counterparty on playback
    const mono = whole ? whole.parts.some((p) => p.archive_format === 'mono') : rec.archive_format === 'mono';
    res.json({
      url: `/api/recordings/${rec.id}/audio?t=${encodeURIComponent(t)}`, peaks: `/api/recordings/${rec.id}/peaks?t=${encodeURIComponent(t)}`, sides: mono ? 'mixed' : 'separate',
      ...(whole ? { call: {
        durationMs: whole.durationMs, startAtMs: (whole.parts.find((p) => p.id === rec.id) || {}).offsetMs || 0,
        parts: whole.parts.map((p) => ({ id: p.id, uuid: p.uuid, index: p.index, offsetMs: p.offsetMs, durationMs: p.duration_ms, recorder: p.recorder_name, segment: p.segment, endReason: p.end_reason })),
      } } : {}),
    });
  }));

  /** The playback file a replay link opens (one recording, or the whole call it is part of). */
  async function linkedFile(req) {
    let claims;
    try { claims = jwt.verify(String(req.query.t || ''), replaySecret); } catch { throw new HttpError(403, 'Replay link expired — reopen the recording'); }
    if (claims.rid !== Number(req.params.id) || claims.sub !== req.user.id) throw new HttpError(403, 'Replay link not valid for this user');
    const rec = await load(req);
    require_(req, rec, 'recordings.replay', 'play');
    const { verifyOnReplay } = await settings.get('archive');
    const whole = claims.call ? wholeCall(req, rec, 'recordings.replay') : null;
    if (claims.call && !whole) throw new HttpError(403, 'The whole call can no longer be played — reopen the recording');
    const out = whole ? await recordings.replayCallFile(rec, verifyOnReplay) : await recordings.replayFile(rec, verifyOnReplay);
    if (out.error) {
      if (out.status === 409) await audit.record({ user: null, action: 'recording.integrity-failed', targetType: 'recording', targetId: rec.uuid, details: { error: out.error } });
      throw new HttpError(out.status, out.error);
    }
    return { rec, file: out.file };
  }

  // the audio itself: served with range support, so the browser streams it and seeks without downloading it all
  r.get('/:id/audio', need('recordings.replay'), wrap(async (req, res) => {
    const { file } = await linkedFile(req);
    res.set('Cache-Control', 'private, no-store');
    res.sendFile(file, { headers: { 'Content-Type': 'audio/wav' } });
  }));

  // the waveform overview for the same link (a few KB, whatever the call's length)
  r.get('/:id/peaks', need('recordings.replay'), wrap(async (req, res) => {
    const { rec, file } = await linkedFile(req);
    res.set('Cache-Control', 'private, no-store');
    res.json(await recordings.replayPeaks(rec, file));
  }));

  // single-recording download (stereo WAV: left = local, right = remote) — a separate right from replay
  r.get('/:id/download', need('recordings.download'), wrap(async (req, res) => {
    const rec = await load(req);
    require_(req, rec, 'recordings.download', 'download');
    // the whole call (its parts joined) unless one part is asked for (?part=1); always hash-checked before it leaves
    const whole = wholeCall(req, rec, 'recordings.download');
    const out = whole ? await recordings.replayCallFile(rec, true) : await recordings.replayFile(rec, true);
    if (out.error) throw new HttpError(out.status, out.error);
    for (const uuid of whole ? whole.parts.map((p) => p.uuid) : [rec.uuid]) {
      await audit.record({ ...actor(req), action: 'recording.downloaded', targetType: 'recording', targetId: uuid,
        details: { format: 'wav-stereo', ...(whole ? { wholeCall: true, parts: whole.parts.map((p) => p.uuid) } : {}) } });
    }
    const stamp = new Date(rec.start_time).toISOString().replace(/[:.]/g, '-').slice(0, 19);
    res.set('Cache-Control', 'private, no-store');
    res.download(out.file, `recording-${stamp}-${rec.uuid.slice(0, 8)}${path.extname(out.file)}`);
  }));

  // an archived original (e.g. the platform's MP4) or a chat attachment — hash-checked before it leaves the archive
  r.get('/:id/files/:fileId', need('recordings.download'), wrap(async (req, res) => {
    const rec = await load(req);
    require_(req, rec, 'recordings.download', 'download');
    if (rec.status !== 'archived') throw new HttpError(410, `Recording is ${rec.status}`);
    const f = rec.files.find((x) => String(x.id) === String(req.params.fileId));
    if (!f) throw new HttpError(404, 'File not found');
    const { rows: [{ file_key: key }] } = await db().query('SELECT file_key FROM recording_streams WHERE id = $1', [f.id]);
    const v = await store.verify(key, f.sha256);
    if (!v.ok) {
      await db().query("UPDATE recordings SET integrity_status = 'failed', integrity_checked_at = now() WHERE id = $1", [rec.id]);
      await audit.record({ user: null, action: 'recording.integrity-failed', targetType: 'recording', targetId: rec.uuid, details: { file: key } });
      throw new HttpError(409, 'Integrity check failed — the archived file does not match its hash');
    }
    await audit.record({ ...actor(req), action: 'recording.file-downloaded', targetType: 'recording', targetId: rec.uuid, details: { file: f.file_name || f.label, kind: f.kind, sha256: f.sha256 } });
    res.set('Cache-Control', 'private, no-store');
    res.download(await store.abs(key), (f.file_name || `${f.label}`).replace(/[\\/:*?"<>|]/g, '_'));
  }));

  r.put('/:id/notes', need('recordings.review'), wrap(async (req, res) => {
    const rec = await load(req);
    require_(req, rec, 'recordings.review', 'annotate');
    const notes = str(req.body.notes, 'notes', { max: 4000 });
    await db().query('UPDATE recordings SET notes = $2 WHERE id = $1', [rec.id, notes]);
    await db().query('SELECT refresh_recording_search($1)', [rec.id]);
    await audit.record({ ...actor(req), action: 'recording.notes-updated', targetType: 'recording', targetId: rec.uuid, details: { from: rec.notes, to: notes } });
    res.json({ ok: true });
  }));

  r.put('/:id/review', need('recordings.review'), wrap(async (req, res) => {
    const rec = await load(req);
    require_(req, rec, 'recordings.review', 'review');
    const reviewed = req.body.reviewed !== false;
    const { rowCount } = reviewed
      ? await db().query('INSERT INTO recording_reviews (recording_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [rec.id, req.user.id])
      : await db().query('DELETE FROM recording_reviews WHERE recording_id = $1 AND user_id = $2', [rec.id, req.user.id]);
    if (rowCount) {
      await audit.record({ ...actor(req), action: reviewed ? 'recording.reviewed' : 'recording.review-cleared', targetType: 'recording', targetId: rec.uuid });
    }
    res.json({ reviewed });
  }));

  r.post('/:id/verify', need('archive.view'), wrap(async (req, res) => {
    const rec = await load(req);
    if (rec.status !== 'archived') throw new HttpError(410, `Recording is ${rec.status}`);
    const { rows: streams } = await db().query('SELECT label, file_key, sha256 FROM recording_streams WHERE recording_id = $1 ORDER BY kind, label', [rec.id]);
    const checks = [];
    for (const s of streams) checks.push({ file: s.file_key.slice(rec.archive_key.length + 1), ...(await store.verify(s.file_key, s.sha256)) });
    checks.push({ file: 'metadata.json', ...(await store.verify(`${rec.archive_key}/metadata.json`, rec.manifest_sha256)) });
    const ok = checks.every((c) => c.ok);
    await db().query('UPDATE recordings SET integrity_status = $2, integrity_checked_at = now() WHERE id = $1', [rec.id, ok ? 'ok' : 'failed']);
    await audit.record({ ...actor(req), action: ok ? 'recording.verified' : 'recording.integrity-failed', targetType: 'recording', targetId: rec.uuid, details: { files: checks.map((c) => ({ file: c.file, ok: c.ok })) } });
    res.json({ ok, checks: checks.map((c) => ({ file: c.file, ok: c.ok })) });
  }));

  return r;
};
