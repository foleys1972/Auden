'use strict';
/**
 * Ingest API used by recorder nodes (not by people). Authenticated with a per-recorder bearer token.
 *
 *   GET  /api/ingest/config                 recorder settings from the console (allowed SBCs, ports …)
 *   POST /api/ingest/heartbeat              health: active calls, spool depth, version
 *   PUT  /api/ingest/sessions/:key/files/:name   raw file body; header X-Sha256; server re-hashes
 *   POST /api/ingest/sessions/:key          JSON session description → archived recording (idempotent)
 *
 * Auden Oversight (role "oversight"; retired "transcriber" nodes too) takes transcription jobs:
 *   GET  /api/ingest/transcriber/jobs                  calls that have finished the speech check
 *   GET  /api/ingest/transcriber/jobs/:id/audio/:file  one side of that call (WAV)
 *   POST /api/ingest/transcriber/jobs/:id              the lines, or { error } when the engine failed
 *
 * Auden Oversight (role "oversight"; retired "reviewer" nodes too) reads archived calls and chats. It does not copy the audio.
 *   GET  /api/ingest/review/recordings              ?traderId= for one person's calls and chats
 *   GET  /api/ingest/review/people                  find a person (trader) by name, login, extension or identity
 *   GET  /api/ingest/review/recordings/:id
 *   GET  /api/ingest/review/recordings/:id/audio
 *   POST /api/ingest/review/preserve                 legal hold so retention does not delete a case's calls
 *
 * Import servers (role "importer") also use:
 *   GET  /api/ingest/importer/jobs                         integrations assigned to this importer, with settings and secrets
 *   PUT  /api/ingest/importer/cursors/:integration/:stream resume point after a successful fetch
 *   POST /api/ingest/importer/status/:integration          health of one import (shown on the Integrations page)
 *   POST /api/ingest/chats/:key                            chat batch → new or appended chat record (idempotent per message)
 *
 * A session is archived only if every file the recorder lists has been received with a matching hash.
 * The recorder deletes its spooled copy only after this returns the archived hashes.
 */
const fs = require('fs');
const roles = require('../services/node-roles');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { pipeline } = require('stream/promises');
const { db, tx } = require('../db');
const settings = require('../services/settings');
const topology = require('../services/topology');
const upgradeSafety = require('../services/upgrade-safety');
const nodeEvents = require('../services/node-events');
const audit = require('../services/audit');
const processing = require('../services/processing');
const transcription = require('../services/transcription');
const reviewFeed = require('../services/review-feed');
const { ingest, ingestChat } = require('../services/ingest');
const types = require('../services/integration-types');
const secretsSvc = require('../services/secrets');
const paths = require('../paths');
const { wrap, HttpError } = require('../http');

const KEY_RE = /^[A-Za-z0-9._@-]{1,200}$/;
const AUDIO_RE = /^stream-[A-Za-z0-9_-]{1,20}(?:\.\d{3})?\.wav$/;
// importers also upload the platform's original file, chat batches and attachments
const FILE_RE = /^(stream-[A-Za-z0-9_-]{1,20}(?:\.\d{3})?\.wav|(original|att|chat)-[A-Za-z0-9_-]{1,60}(\.[A-Za-z0-9]{1,8})?)$/;
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const APP_VERSION_RE = /^\d+\.\d+\.\d+(?:\.\d+)?$/;

/** Bearer token "rec_<id>_<secret>" → recorder row. */
async function recorderAuth(req, res, next) {
  try {
    const m = /^Bearer\s+rec_(\d+)_([A-Za-z0-9_-]{20,})$/.exec(req.get('Authorization') || '');
    if (!m) return res.status(401).json({ error: 'recorder token required' });
    const { rows: [r] } = await db().query(
      'SELECT r.*, g.max_calls_per_logger AS group_max_calls FROM recorders r LEFT JOIN recording_groups g ON g.id = r.group_id WHERE r.id = $1', [Number(m[1])],
    );
    const expected = r ? Buffer.from(r.token_hash, 'hex') : Buffer.alloc(32);
    const given = Buffer.from(sha256(`rec_${m[1]}_${m[2]}`), 'hex');
    if (!r || !crypto.timingSafeEqual(expected, given)) return res.status(401).json({ error: 'invalid recorder token' });
    if (!r.enabled) return res.status(403).json({ error: 'recorder is disabled in the console' });
    req.recorder = r;
    return next();
  } catch (err) {
    return next(err);
  }
}

const sessionDir = (recorderId, key) => path.join(paths.incomingDir(), String(recorderId), key);

const clip = (v, n) => (v == null ? null : String(v).slice(0, n));
/** Keeps only the expected fields of a logger's live-call list (it is shown to users). */
function liveCallsOf(list) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, 1000).filter((c) => c && c.key).map((c) => ({
    key: clip(c.key, 80),
    kind: c.kind === 'cisco' ? 'cisco' : c.kind === 'vrcommand' ? 'vrcommand' : 'siprec',
    startTime: Number.isNaN(new Date(c.startTime).getTime()) ? null : new Date(c.startTime).toISOString(),
    localParty: clip(c.localParty, 200),
    remoteParty: clip(c.remoteParty, 200),
    identities: (Array.isArray(c.identities) ? c.identities : []).slice(0, 8)
      .filter((i) => i && i.kind && i.value != null).map((i) => ({ kind: clip(i.kind, 40), value: clip(i.value, 200) })),
    sourceIntegrationId: Number(c.sourceIntegrationId) || null,
    streams: Number(c.streams) || 0,
    // previous-hop address:port from the recording INVITE; the console names the router that matches it
    routers: (Array.isArray(c.routers) ? c.routers : []).slice(0, 4).map((x) => clip(x, 80)).filter((x) => /^[A-Za-z0-9._:-]{3,80}$/.test(x) || /^\[[0-9a-f:.]+\](?::\d{1,5})?$/i.test(x)),
    // the SIP Call-IDs of the call's recording legs: a router moves exactly these if the logger fails
    callIds: (Array.isArray(c.callIds) ? c.callIds : []).slice(0, 4).map((x) => clip(x, 300)).filter(Boolean),
  }));
}

async function applyUpgradeResult(recorder, status, result, log) {
  if (!result || recorder.role !== 'logger') return false;
  return tx(async (c) => {
    const { rows: [job] } = await c.query(
      `SELECT q.*, p.version FROM recorder_upgrade_requests q
       JOIN recorder_upgrade_packages p ON p.id = q.package_id
       WHERE q.id = $1 AND q.recorder_id = $2 FOR UPDATE OF q`,
      [result.id, recorder.id],
    );
    if (job && job.status === 'completed' && result.status === 'completed' &&
        result.version === job.version && status.appVersion === job.version) return true;
    if (job && job.status === 'failed' && result.status === 'failed' && result.version === job.version) return true;
    if (!job || !['delivered', 'installing', 'completed'].includes(job.status)) {
      log.warn({ recorder: recorder.name, requestId: result.id }, 'ignored upgrade result for an unknown or inactive request');
      return false;
    }
    if (job.status === 'completed' && result.status !== 'failed') return false;
    if (result.version !== job.version ||
        (result.status === 'completed' && status.appVersion !== job.version)) {
      log.warn({ recorder: recorder.name, requestId: result.id, reportedVersion: result.version, appVersion: status.appVersion },
        'ignored upgrade result with a version mismatch');
      return false;
    }
    if (result.status === 'failed') {
      await c.query(
        "UPDATE recorder_upgrade_requests SET status = 'failed', error = $2 WHERE id = $1",
        [job.id, clip(result.error || 'Logger upgrade failed', 500)],
      );
      if (job.status === 'completed') {
        const { rows: [locked] } = await c.query('SELECT * FROM recorders WHERE id = $1 FOR UPDATE', [recorder.id]);
        if (locked && locked.mode === 'active') {
          await topology.setRecorderMode(c, {
            recorder: locked, mode: 'draining', reason: `upgrade to ${job.version} failed after reporting healthy`,
            system: true, moveCalls: true,
          });
        }
      }
      await audit.record({ user: null, action: 'logger.upgrade-failed', targetType: 'recorder', targetId: recorder.id,
        details: { requestId: job.id, version: job.version, error: clip(result.error || 'Logger upgrade failed', 500) } }, c);
      return true;
    }

    const { rows: [locked] } = await c.query('SELECT * FROM recorders WHERE id = $1 FOR UPDATE', [recorder.id]);
    if (!locked || locked.mode !== 'maintenance') {
      log.warn({ recorder: recorder.name, requestId: result.id, mode: locked && locked.mode }, 'logger did not remain in maintenance after upgrade');
      return false;
    }
    await c.query(
      "UPDATE recorder_upgrade_requests SET status = 'completed', completed_at = now(), error = NULL WHERE id = $1",
      [job.id],
    );
    await topology.setRecorderMode(c, {
      recorder: locked, mode: 'active', reason: `upgrade to ${job.version} completed`, system: true,
    });
    await audit.record({ user: null, action: 'logger.upgrade-completed', targetType: 'recorder', targetId: recorder.id,
      details: { requestId: job.id, version: job.version } }, c);
    return true;
  });
}

async function applyUpgradeHealth(recorder, status) {
  if (recorder.role !== 'logger' || !status.appVersion || !status.startedAt ||
      ![1, 2, 3].includes(Number(status.upgradeAgentVersion))) return null;
  return tx(async (c) => {
    const { rows: [job] } = await c.query(
      `SELECT q.id, q.status, q.requested_instance, p.version FROM recorder_upgrade_requests q
       JOIN recorder_upgrade_packages p ON p.id = q.package_id
      WHERE q.recorder_id = $1 AND q.status IN ('installing', 'completed') AND p.version = $2
       ORDER BY q.id DESC LIMIT 1 FOR UPDATE OF q`,
      [recorder.id, status.appVersion],
    );
    if (!job || job.requested_instance === status.startedAt) return null;
    if (job.status === 'completed') return { id: job.id, version: job.version };
    if (status.activeCalls !== 0 || status.spoolSessions !== 0) return null;
    const { rows: [locked] } = await c.query('SELECT * FROM recorders WHERE id = $1 FOR UPDATE', [recorder.id]);
    if (!locked || locked.mode !== 'maintenance') return null;
    if (Number(status.upgradeAgentVersion) === 3) return { id: job.id, version: job.version };
    await c.query(
      "UPDATE recorder_upgrade_requests SET status = 'completed', completed_at = now(), error = NULL WHERE id = $1",
      [job.id],
    );
    await topology.setRecorderMode(c, {
      recorder: locked, mode: 'active', reason: `upgrade to ${job.version} reported healthy`, system: true,
    });
    await audit.record({ user: null, action: 'logger.upgrade-completed', targetType: 'recorder', targetId: recorder.id,
      details: { requestId: job.id, version: job.version } }, c);
    return { id: job.id, version: job.version };
  });
}

/** True when the file's SHA-256 matches. Reads in 1 MiB chunks so big files are never held in memory. */
function verifyHash(file, expected) {
  const hash = crypto.createHash('sha256');
  const buf = Buffer.allocUnsafe(1024 * 1024);
  const fd = fs.openSync(file, 'r');
  try {
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex') === String(expected || '').toLowerCase();
}

const participantsOf = (list) => (Array.isArray(list) ? list : []).slice(0, 500)
  .filter((p) => p && typeof p.kind === 'string' && p.value != null && String(p.value).trim())
  .map((p) => ({ kind: clip(p.kind, 40), value: clip(p.value, 300), name: clip(p.name, 200), internal: typeof p.internal === 'boolean' ? p.internal : undefined }));

const transcriptOf = (list) => (Array.isArray(list) ? list : []).slice(0, 20000)
  .filter((t) => t && typeof t.text === 'string' && Number.isFinite(Number(t.startMs)) && Number.isFinite(Number(t.endMs)))
  .map((t) => ({ streamLabel: clip(t.streamLabel, 40), speaker: clip(t.speaker, 200), startMs: Math.max(0, Math.round(Number(t.startMs))), endMs: Math.max(0, Math.round(Number(t.endMs))), text: t.text.slice(0, 20000), confidence: Number.isFinite(t.confidence) ? t.confidence : null }));

/** An importer may only write to integrations assigned to it. */
async function assignedIntegration(recorder, integrationId) {
  const { rows: [i] } = await db().query('SELECT * FROM integrations WHERE id = $1', [Number(integrationId) || 0]);
  if (!i || String(i.importer_id) !== String(recorder.id)) throw new HttpError(403, `integration ${integrationId} is not assigned to this import server`);
  return i;
}

module.exports = function ingestRoutes(log) {
  const r = express.Router();
  r.use(recorderAuth);

  r.get('/config', wrap(async (req, res) => {
    const rec = await settings.get('recorder');
    // allowed to send this node calls: its group's sources (SBCs, CUCM nodes), its own integration's servers, and the routers
    const sourceIds = new Set();
    if (req.recorder.integration_id) sourceIds.add(req.recorder.integration_id);
    if (req.recorder.group_id) {
      const { rows } = await db().query('SELECT integration_id FROM recording_group_sources WHERE group_id = $1', [req.recorder.group_id]);
      rows.forEach((x) => sourceIds.add(x.integration_id));
    }
    const { rows: eps } = await db().query(
      `SELECT e.address FROM integration_endpoints e JOIN integrations i ON i.id = e.integration_id
       WHERE e.integration_id = ANY($1::bigint[]) AND e.enabled
         AND (i.type = ANY($2::text[]) OR e.mode = 'active')`, [[...sourceIds], types.RECORDING_TYPES],
    );
    const allowed = new Set(await topology.resolveAddresses(eps.map((e) => e.address), log, { strict: req.recorder.role === 'logger' }));
    const { rows: routers } = await db().query("SELECT status FROM recorders WHERE role = 'router' AND enabled");
    routers.forEach((x) => { if (x.status && x.status.address) allowed.add(x.status.address); });
    let integration = null;
    if (req.recorder.integration_id) {
      const { rows: [i] } = await db().query('SELECT id, name, type, config FROM integrations WHERE id = $1', [req.recorder.integration_id]);
      integration = i ? { id: i.id, name: i.name, type: i.type, recordingMode: i.config.recordingMode || null } : null;
    }
    // what this logger's recording group records. A VRCOMMAND source is answered on the logger itself.
    let sources = [];
    if (req.recorder.group_id) {
      const { rows } = await db().query(
        `SELECT i.id, i.type, i.config FROM recording_group_sources s JOIN integrations i ON i.id = s.integration_id WHERE s.group_id = $1 AND i.retired_at IS NULL`,
        [req.recorder.group_id],
      );
      const vrcIds = rows.filter((i) => i.type === 'bt_vrcommand').map((i) => i.id);
      const { rows: veps } = vrcIds.length
        ? await db().query(
          `SELECT e.integration_id, e.address FROM integration_endpoints e
           WHERE e.integration_id = ANY($1::bigint[]) AND e.enabled`, [vrcIds],
        )
        : { rows: [] };
      sources = await Promise.all(rows.map(async (i) => {
        if (i.type !== 'bt_vrcommand') return { id: Number(i.id), type: i.type };
        const cfg = i.config || {};
        return {
          id: Number(i.id), type: i.type,
          listenPort: Number(cfg.listenPort) || 2068,
          keepAliveMs: Number(cfg.keepAliveMs) || 0,
          maxStations: Number(cfg.maxStations) || 200,
          maxCalls: Number(cfg.maxCalls) || 32,
          allowed: await topology.resolveAddresses(veps.filter((e) => String(e.integration_id) === String(i.id)).map((e) => e.address), log, { strict: req.recorder.role === 'logger' }),
        };
      }));
    }
    const routerPeers = req.recorder.role === 'logger' ? await topology.routerPeerAddresses() : [];
    const sourceSyncAvailable = req.recorder.role === 'logger' && await topology.sourceSyncAvailable();
    res.json({
      routerPeers,
      ...(sourceSyncAvailable ? { sourceAdmissionProtocol: 1 } : {}),
      recorder: {
        id: req.recorder.id, name: req.recorder.name, role: req.recorder.role, groupId: req.recorder.group_id,
        integrationId: req.recorder.integration_id, mode: req.recorder.mode, maxSessions: topology.consoleLimit(req.recorder),
        moveCalls: !!req.recorder.drain_move && req.recorder.mode !== 'active',
      },
      integration, sources, settings: rec, allowedSources: [...allowed],
    });
  }));

  /** Heartbeat: the node reports its state; the reply carries the mode the console wants it in. */
  r.post('/heartbeat', express.json({ limit: '2mb' }), wrap(async (req, res) => {
    const b = req.body || {};
    const status = {
      version: String(b.version || '').slice(0, 40),
      sourceAdmission: req.recorder.role === 'logger' ? require('../services/source-admission').acknowledgement(b.sourceAdmission) : undefined,
      sourceAdmissionProtocol: req.recorder.role === 'router' && b.sourceAdmissionProtocol === 1 ? 1 : undefined,
      appVersion: APP_VERSION_RE.test(String(b.appVersion || '')) ? String(b.appVersion) : null,
      upgradeAgentVersion: [1, 2, 3].includes(Number(b.upgradeAgentVersion)) ? Number(b.upgradeAgentVersion) : undefined,
      activeCalls: Number(b.activeCalls) || 0,
      spoolSessions: Number(b.spoolSessions) || 0,
      spoolBytes: Number(b.spoolBytes) || 0,
      uploadErrors: Number(b.uploadErrors) || 0,
      placedCalls: Number(b.placedCalls) || 0,
      // routers: counters since start (calls not placed on any logger, refused while draining, re-placed after a full logger)
      noLogger: b.noLogger !== undefined ? Number(b.noLogger) || 0 : undefined,
      refused: b.refused !== undefined ? Number(b.refused) || 0 : undefined,
      overflow: b.overflow !== undefined ? Number(b.overflow) || 0 : undefined,
      startedAt: b.startedAt ? clip(b.startedAt, 40) : undefined,
      callsMoved: b.callsMoved !== undefined ? Number(b.callsMoved) || 0 : undefined,
      callsHandedOver: b.callsHandedOver !== undefined ? Number(b.callsHandedOver) || 0 : undefined,
      callsNotHandedOver: b.callsNotHandedOver !== undefined ? Number(b.callsNotHandedOver) || 0 : undefined,
      callsNotMoved: b.callsNotMoved !== undefined ? Number(b.callsNotMoved) || 0 : undefined,
      failovers: b.failovers !== undefined ? Number(b.failovers) || 0 : undefined,
      portCapacity: Number(b.portCapacity) || undefined, // calls the logger's RTP port range can hold
      capacity: Number(b.capacity) || undefined,         // calls it will take: min(session limit, port capacity)
      rtpPorts: /^\d{1,5}-\d{1,5}$/.test(String(b.rtpPorts || '')) ? String(b.rtpPorts) : undefined,
      sipListening: String(b.sipListening || '').slice(0, 200),
      vrcListening: b.vrcListening ? String(b.vrcListening).slice(0, 200) : undefined, // routers: IPTrade ports turrets connect to
      vrcListeners: Array.isArray(b.vrcListeners) ? b.vrcListeners.map((a) => String(a)).filter((a) => /^[A-Za-z0-9.-]+:\d{1,5}$/.test(a)).slice(0, 8) : undefined,
      sipAddress: /^[A-Za-z0-9.-]+:\d{1,5}$/.test(String(b.sipAddress || '')) ? String(b.sipAddress) : null, // where routers reach this logger
      actualMode: ['active', 'draining', 'maintenance'].includes(b.actualMode) ? b.actualMode : null,
      address: (req.ip || '').replace(/^::ffff:/, ''),
      hostname: /^[A-Za-z0-9._-]{1,100}$/.test(String(b.hostname || '')) ? String(b.hostname) : null,
      liveCalls: liveCallsOf(b.liveCalls), // the calls being recorded right now (dashboard live view)
      // loggers: G.722 / G.729 / Opus decoding (running, waiting) and how busy the server is (background work backs off)
      decoding: b.decoding && typeof b.decoding === 'object' ? {
        running: Number(b.decoding.running) || 0, waiting: Number(b.decoding.waiting) || 0, parallel: Number(b.decoding.parallel) || 0, max: Number(b.decoding.max) || 0,
      } : undefined,
      contention: b.contention && typeof b.contention === 'object' ? {
        cpuPct: Number(b.contention.cpuPct) || 0, lagMs: Number(b.contention.lagMs) || 0, waits: Number(b.contention.waits) || 0,
        waitedMs: Number(b.contention.waitedMs) || 0, forced: Number(b.contention.forced) || 0, busy: b.contention.busy ? clip(b.contention.busy, 200) : null,
      } : undefined,
      imports: Array.isArray(b.imports) ? b.imports.slice(0, 200).filter((x) => x && x.integrationId).map((x) => ({
        integrationId: Number(x.integrationId) || null, type: clip(x.type, 40), running: !!x.running,
        lastRunAt: x.lastRunAt ? clip(x.lastRunAt, 40) : null, imported: Number(x.imported) || 0, errors: Number(x.errors) || 0,
      })) : undefined,
    };
    if (req.recorder.role === 'logger' && b.sourceAdmission && !status.sourceAdmission) {
      log.warn({ recorder: req.recorder.name }, 'ignored malformed source admission acknowledgement');
    }
    const rawUpgradeResult = b.upgradeResult;
    const upgradeResult = rawUpgradeResult && Number.isInteger(Number(rawUpgradeResult.id)) &&
      Number(rawUpgradeResult.id) > 0 && ['completed', 'failed'].includes(rawUpgradeResult.status) &&
      APP_VERSION_RE.test(String(rawUpgradeResult.version || ''))
      ? {
        id: Number(rawUpgradeResult.id), status: rawUpgradeResult.status, version: String(rawUpgradeResult.version),
        error: rawUpgradeResult.status === 'failed' ? clip(rawUpgradeResult.error || 'Logger upgrade failed', 500) : null,
      }
      : null;
    if (rawUpgradeResult && !upgradeResult) log.warn({ recorder: req.recorder.name }, 'ignored malformed logger upgrade result');
    await db().query('UPDATE recorders SET last_seen_at = now(), status = $2 WHERE id = $1', [req.recorder.id, status]);
    let mode = await topology.onHeartbeat(req.recorder, status);
    const upgradeResultAccepted = await applyUpgradeResult(req.recorder, status, upgradeResult, log);
    if (upgradeResultAccepted && upgradeResult.status === 'completed') mode = 'active';
    if (upgradeResultAccepted && upgradeResult.status === 'failed') {
      const { rows: [current] } = await db().query('SELECT mode FROM recorders WHERE id = $1', [req.recorder.id]);
      if (current) mode = current.mode;
    }
    const upgradeHealthAccepted = await applyUpgradeHealth(req.recorder, status);
    if (upgradeHealthAccepted && Number(status.upgradeAgentVersion) !== 3) mode = 'active';
    if (req.recorder.role === 'logger' && status.startedAt) {
      await db().query(
        `UPDATE recorder_restart_requests SET status = 'completed', completed_at = now()
         WHERE recorder_id = $1 AND status = 'delivered' AND requested_instance <> $2`,
        [req.recorder.id, status.startedAt],
      );
    }
    // the node's captured log entries (common/logging.js): stored for search, alerting and forwarding
    if (Array.isArray(b.events) && b.events.length || Number(b.eventsDropped) > 0) {
      await nodeEvents.store(req.recorder, b.events, Number(b.eventsDropped) || 0).catch((err) => log.warn({ err: err.message, node: req.recorder.name }, 'could not store node events'));
    }
    const { captureLevel } = await settings.get('monitoring');
    // loggers: the recording length for long calls, applied without a restart
    const rec = req.recorder.role === 'logger' ? await settings.get('recorder') : null;
    const split = rec ? { splitMinutes: rec.splitMinutes || 0, splitScope: rec.splitScope || 'speaker', splitAlign: rec.splitAlign !== false } : undefined;
    // moveCalls: a drained logger closes IPTrade control sessions so the turret continues those calls on its next logger
    const moveCalls = req.recorder.role === 'logger' && !!req.recorder.drain_move && mode !== 'active';
    const routerPeers = req.recorder.role === 'logger' ? await topology.routerPeerAddresses() : undefined;
    const sourceSyncAvailable = req.recorder.role === 'logger' && await topology.sourceSyncAvailable();
    let restart;
    let upgrade;
    if (req.recorder.role === 'logger') {
      const { rows: [pending] } = await db().query(
        `SELECT id, status, requested_instance FROM recorder_restart_requests
         WHERE recorder_id = $1 AND status IN ('pending', 'delivered') ORDER BY id DESC LIMIT 1`,
        [req.recorder.id],
      );
      if (pending && pending.status === 'pending' && mode === 'maintenance' && status.activeCalls === 0 && status.spoolSessions === 0) {
        await db().query(
          "UPDATE recorder_restart_requests SET status = 'delivered', delivered_at = now() WHERE id = $1 AND status = 'pending'",
          [pending.id],
        );
        restart = { id: pending.id };
      } else if (pending && pending.status === 'delivered' && pending.requested_instance === status.startedAt) {
        restart = { id: pending.id };
      }
      const { rows: [upgradeRequest] } = await db().query(
        `SELECT q.id, q.status, q.requested_instance, p.version, p.sha256, p.size_bytes
         FROM recorder_upgrade_requests q JOIN recorder_upgrade_packages p ON p.id = q.package_id
         WHERE q.recorder_id = $1 AND q.status IN ('pending', 'delivered')
         ORDER BY q.id DESC LIMIT 1`,
        [req.recorder.id],
      );
      if (upgradeRequest && upgradeRequest.status === 'pending') {
        if (upgradeRequest.requested_instance !== status.startedAt) {
          await db().query(
            "UPDATE recorder_upgrade_requests SET status = 'failed', error = 'Logger restarted before the package was delivered' WHERE id = $1 AND status = 'pending'",
            [upgradeRequest.id],
          );
        } else if (Number(status.upgradeAgentVersion) !== 3) {
          await db().query(
            "UPDATE recorder_upgrade_requests SET status = 'failed', error = 'Logger requires the updated upgrade bootstrap' WHERE id = $1 AND status = 'pending'",
            [upgradeRequest.id],
          );
        } else if (mode === 'maintenance' && status.activeCalls === 0 && status.spoolSessions === 0) {
          const safety = await upgradeSafety.evaluate(req.recorder.id);
          if (safety.safe) {
            await db().query(
              "UPDATE recorder_upgrade_requests SET status = 'delivered', delivered_at = now(), error = NULL WHERE id = $1 AND status = 'pending'",
              [upgradeRequest.id],
            );
            upgrade = { id: upgradeRequest.id, version: upgradeRequest.version, sha256: upgradeRequest.sha256,
              sizeBytes: upgradeRequest.size_bytes, url: `/api/ingest/upgrades/${upgradeRequest.id}/package` };
          } else {
            await db().query(
              "UPDATE recorder_upgrade_requests SET error = $2 WHERE id = $1 AND status = 'pending' AND error IS DISTINCT FROM $2",
              [upgradeRequest.id, safety.reason],
            );
          }
        }
      } else if (upgradeRequest && upgradeRequest.status === 'delivered') {
        if (upgradeRequest.requested_instance !== status.startedAt) {
          await db().query(
            "UPDATE recorder_upgrade_requests SET status = 'failed', error = 'Logger restarted before installation began' WHERE id = $1 AND status = 'delivered'",
            [upgradeRequest.id],
          );
          await audit.record({ user: null, action: 'logger.upgrade-failed', targetType: 'recorder', targetId: req.recorder.id,
            details: { requestId: upgradeRequest.id, version: upgradeRequest.version, error: 'Logger restarted before installation began' } });
        } else {
          upgrade = { id: upgradeRequest.id, version: upgradeRequest.version, sha256: upgradeRequest.sha256,
            sizeBytes: upgradeRequest.size_bytes, url: `/api/ingest/upgrades/${upgradeRequest.id}/package` };
        }
      }
    }
    const pace = roles.canTranscribe(req.recorder.role) ? await transcription.capturePace(req.recorder) : undefined;
    // Auden Oversight learns Capture's cloud policy before it claims a call, not only with the call
    const policy = pace ? { cloud: (await settings.get('processing')).transcriptionCloud === true } : undefined;
    res.json({ ok: true, mode, maxSessions: topology.consoleLimit(req.recorder), captureLevel,
      ...(sourceSyncAvailable ? { sourceAdmissionProtocol: 1 } : {}),
      ...(upgradeResult ? { upgradeResultAccepted } : {}), ...(upgradeHealthAccepted ? { upgradeHealthAccepted } : {}),
      ...(split ? { split } : {}),
      ...(pace ? { pace, policy } : {}),
      ...(req.recorder.role === 'logger' ? { moveCalls, routerPeers, ...(restart ? { restart } : {}), ...(upgrade ? { upgrade } : {}) } : {}) }); // own limit, capped by the pool's calls per logger
  }));

  r.get('/upgrades/:requestId/package', wrap(async (req, res) => {
    if (req.recorder.role !== 'logger') throw new HttpError(403, 'logger upgrades only');
    const requestId = Number(req.params.requestId);
    if (!Number.isInteger(requestId) || requestId <= 0) throw new HttpError(400, 'invalid upgrade request id');
    const { rows: [pkg] } = await db().query(
      `SELECT p.storage_key, p.file_name, p.size_bytes
       FROM recorder_upgrade_requests q JOIN recorder_upgrade_packages p ON p.id = q.package_id
       WHERE q.id = $1 AND q.recorder_id = $2 AND q.status IN ('delivered', 'installing')`,
      [requestId, req.recorder.id],
    );
    if (!pkg || !/^[0-9a-f-]{36}\.zip$/i.test(pkg.storage_key)) throw new HttpError(404, 'upgrade package is not available');
    const file = path.join(paths.upgradesDir(), pkg.storage_key);
    if (!fs.existsSync(file)) throw new HttpError(404, 'upgrade package file is missing from the console');
    res.set({ 'Content-Type': 'application/zip', 'Content-Length': String(pkg.size_bytes),
      'Content-Disposition': `attachment; filename="${path.basename(pkg.file_name).replace(/["\\\r\n]/g, '_')}"` });
    await pipeline(fs.createReadStream(file), res);
  }));

  r.post('/upgrades/:requestId/status', express.json({ limit: '10kb' }), wrap(async (req, res) => {
    if (req.recorder.role !== 'logger') throw new HttpError(403, 'logger upgrades only');
    const requestId = Number(req.params.requestId);
    if (!Number.isInteger(requestId) || requestId <= 0) throw new HttpError(400, 'invalid upgrade request id');
    if (!req.body || req.body.status !== 'installing') throw new HttpError(400, 'status must be installing');
    const out = await tx(async (c) => {
      const { rows: [job] } = await c.query(
        `SELECT q.id, q.status, p.version FROM recorder_upgrade_requests q
         JOIN recorder_upgrade_packages p ON p.id = q.package_id
         WHERE q.id = $1 AND q.recorder_id = $2 FOR UPDATE OF q`,
        [requestId, req.recorder.id],
      );
      if (!job) throw new HttpError(404, 'upgrade request not found');
      if (job.status === 'installing') return job;
      if (job.status !== 'delivered') throw new HttpError(409, 'upgrade request is no longer available');
      if (req.recorder.mode !== 'maintenance' ||
          Number((req.recorder.status || {}).activeCalls) !== 0 ||
          Number((req.recorder.status || {}).spoolSessions) !== 0) {
        throw new HttpError(409, 'Logger must remain empty and in maintenance until the upgrade starts');
      }
      const safety = await upgradeSafety.evaluate(req.recorder.id, c);
      if (!safety.safe) throw new HttpError(409, `Upgrade is blocked to protect recording continuity: ${safety.reason}`);
      await c.query(
        "UPDATE recorder_upgrade_requests SET status = 'installing', installing_at = now() WHERE id = $1",
        [job.id],
      );
      await audit.record({ user: null, action: 'logger.upgrade-installing', targetType: 'recorder', targetId: req.recorder.id,
        details: { requestId: job.id, version: job.version } }, c);
      return { ...job, status: 'installing' };
    });
    res.json({ ok: true, status: out.status });
  }));

  /**
   * Routers: the calls a logger was recording at its last heartbeat (SIP Call-IDs). When a logger fails, the
   * router that placed its calls moves exactly these to another logger.
   */
  r.get('/live-calls/:loggerId', wrap(async (req, res) => {
    if (req.recorder.role !== 'router') throw new HttpError(403, 'for routers');
    const { rows: [l] } = await db().query("SELECT id, name, last_seen_at, status FROM recorders WHERE id = $1 AND role = 'logger'", [Number(req.params.loggerId)]);
    if (!l) throw new HttpError(404, 'logger not found');
    const calls = ((l.status || {}).liveCalls || []);
    res.json({ logger: l.name, lastSeenAt: l.last_seen_at, callIds: calls.flatMap((c) => c.callIds || []) });
  }));

  /** Routers: which loggers may take new calls, per group, and which source addresses belong to which group. */
  r.get('/placement', wrap(async (req, res) => {
    if (req.recorder.role !== 'router') throw new HttpError(403, 'placement view is for routers');
    res.json({ ...(await topology.placementView(log, req.recorder.id)), mode: req.recorder.mode, orgUnitId: req.recorder.org_unit_id });
  }));

  r.put('/sessions/:key/files/:name', wrap(async (req, res) => {
    const { key, name } = req.params;
    if (!KEY_RE.test(key) || !FILE_RE.test(name)) throw new HttpError(400, 'bad session key or file name');
    const want = String(req.get('X-Sha256') || '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(want)) throw new HttpError(400, 'X-Sha256 header required');
    const dir = sessionDir(req.recorder.id, key);
    fs.mkdirSync(dir, { recursive: true });
    const final = path.join(dir, name);
    const tmp = `${final}.${process.pid}.part`;
    const hash = crypto.createHash('sha256');
    let bytes = 0;
    await pipeline(req, async function* (src) { for await (const c of src) { hash.update(c); bytes += c.length; yield c; } }, fs.createWriteStream(tmp));
    const got = hash.digest('hex');
    if (got !== want) { fs.rmSync(tmp, { force: true }); throw new HttpError(422, `hash mismatch for ${name}: received ${got}`); }
    fs.renameSync(tmp, final);
    res.json({ name, bytes, sha256: got });
  }));

  r.post('/sessions/:key', express.json({ limit: '2mb' }), wrap(async (req, res) => {
    const key = req.params.key;
    if (!KEY_RE.test(key)) throw new HttpError(400, 'bad session key');
    const recId = req.recorder.id;
    // retry of a session already received for processing: confirm what was received
    const { rows: [queued] } = await db().query('SELECT payload FROM ingest_queue WHERE recorder_id = $1 AND session_key = $2', [recId, key]);
    if (queued) return res.json({ queued: true, duplicate: true, files: processing.receivedFiles(queued.payload) });
    const existing = await db().query(
      `SELECT r.uuid, r.id FROM ingest_sessions s JOIN recordings r ON r.id = s.recording_id WHERE s.recorder_id = $1 AND s.session_key = $2`, [recId, key],
    );
    const archivedFiles = async (recordingId) => (await db().query(
      'SELECT label, sha256, size_bytes FROM recording_streams WHERE recording_id = $1 ORDER BY label', [recordingId],
    )).rows;
    if (existing.rows[0]) {
      // retry of a session already archived: answer the same way so the recorder can clear its spool
      return res.json({ uuid: existing.rows[0].uuid, duplicate: true, files: await archivedFiles(existing.rows[0].id) });
    }
    const b = req.body || {};
    if (!Array.isArray(b.streams) || !b.streams.length) throw new HttpError(400, 'streams required');
    const dir = sessionDir(recId, key);
    const importer = req.recorder.role === 'importer';
    const streams = b.streams.map((s) => {
      if (!FILE_RE.test(s.file || '')) throw new HttpError(400, `bad file name ${s.file}`);
      // loggers send the encoded audio as it arrived (G.722 / G.729 / Opus) as 'original' files beside the WAVs
      const kind = s.kind === 'original' || (importer && s.kind === 'attachment') ? s.kind : 'audio';
      if (kind === 'audio' && !AUDIO_RE.test(s.file)) throw new HttpError(400, `audio streams must be stream-<label>.wav: ${s.file}`);
      if (!/^[A-Za-z0-9_-]{1,40}$/.test(String(s.label || ''))) throw new HttpError(400, `bad stream label ${s.label}`);
      const file = path.join(dir, s.file);
      if (!fs.existsSync(file)) throw new HttpError(409, `file ${s.file} has not been uploaded`);
      if (!verifyHash(file, s.sha256)) throw new HttpError(422, `hash mismatch for ${s.file}`);
      return {
        label: String(s.label), role: ['local', 'remote', 'mixed'].includes(s.role) ? s.role : 'mixed', kind,
        aor: s.aor || null, name: s.name ? String(s.name).slice(0, 255) : null, path: file, contentType: s.contentType ? clip(s.contentType, 100) : null,
      };
    });
    const start = new Date(b.startTime);
    if (Number.isNaN(start.getTime())) throw new HttpError(400, 'startTime required');
    const identities = (Array.isArray(b.identities) ? b.identities : [])
      .filter((x) => x && typeof x.kind === 'string' && typeof x.value === 'string').slice(0, 20);

    if (importer) {
      const integ = await assignedIntegration(req.recorder, b.integrationId);
      const sourceRef = clip(b.sourceRef, 300);
      if (!sourceRef) throw new HttpError(400, 'sourceRef required for imports');
      const out = await ingest({
        startTime: start.toISOString(), endTime: b.endTime || undefined, durationMs: Number(b.durationMs) || undefined,
        callRef: clip(b.callRef, 200), integrationId: integ.id, identities, defaultOrgUnitId: integ.org_unit_id,
        direction: ['inbound', 'outbound', 'internal'].includes(b.direction) ? b.direction : 'unknown',
        localParty: clip(b.localParty, 300), remoteParty: clip(b.remoteParty, 300),
        streams, recorderId: recId, metadataStatus: 'enriched',
        mediaType: ['voice', 'video'].includes(b.mediaType) ? b.mediaType : 'voice', channel: clip(b.channel, 40), subject: clip(b.subject, 500),
        sourceRef, participants: participantsOf(b.participants), source: b.source || null, transcript: transcriptOf(b.transcript),
      });
      await db().query('INSERT INTO ingest_sessions (recorder_id, session_key, recording_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [recId, key, out.id]);
      fs.rmSync(dir, { recursive: true, force: true });
      log.info({ importer: req.recorder.name, session: key, uuid: out.uuid, duplicate: !!out.duplicate }, 'import archived');
      return res.status(out.duplicate ? 200 : 201).json({ uuid: out.uuid, duplicate: !!out.duplicate, files: await archivedFiles(out.id) });
    }
    if (req.recorder.role !== 'logger') throw new HttpError(403, 'only loggers and importers upload recordings');
    const audioAt = streams.map((s, i) => i).filter((i) => streams[i].kind === 'audio');
    if (!audioAt.length) throw new HttpError(400, 'a recording needs at least one audio stream');
    // the source integration the router reported for this call, if it belongs to this logger's group
    let integrationId = req.recorder.integration_id;
    if (b.sourceIntegrationId) {
      const { rows: [ok] } = await db().query(
        'SELECT 1 FROM recording_group_sources WHERE group_id = $1 AND integration_id = $2', [req.recorder.group_id, Number(b.sourceIntegrationId)],
      );
      if (ok) integrationId = Number(b.sourceIntegrationId);
    }
    // Cisco Built-in-Bridge calls (Cisco phones via CUCM) carry their own metadata from CUCM; turret feeds such as
    // WBA never have them, so they are not waiting to be enriched. SIPREC calls may be enriched from turret metadata.
    const bib = b.source === 'cisco-bib' || !!b.cisco;
    const vrcommand = b.source === 'bt-vrcommand';
    // received and checked: stage it for post-processing (speech check, transcription, combining), which
    // archives it. The logger is told what was received, so it can free its spool now.
    const job = {
      args: {
        startTime: start.toISOString(), endTime: b.endTime || undefined,
        sipCallId: b.sipCallId || null, callRef: b.callRef || null,
        defaultOrgUnitId: req.recorder.org_unit_id, integrationId, identities,
        direction: ['inbound', 'outbound', 'internal'].includes(b.direction) ? b.direction : 'unknown',
        localParty: b.localParty || null, remoteParty: b.remoteParty || null,
        // SIPREC metadata as received, with vendor fields (BT IPTrade) and their history; bounded by the 2 MB body limit
        recorderId: recId, siprec: b.siprec && typeof b.siprec === 'object' ? b.siprec : null, sbc: typeof b.sbc === 'string' ? clip(b.sbc, 60) : null,
        // what the recording INVITE(s) said (Cisco legs / SIPREC): for the call metadata. Bounded in size.
        cisco: b.cisco && typeof b.cisco === 'object' && JSON.stringify(b.cisco).length < 60000 ? b.cisco : null,
        // set when a router moved this call here after its first logger failed: this recording continues that one
        // planned: moved for maintenance rather than after a failure
        takeover: b.takeover && typeof b.takeover === 'object' ? { fromLogger: Number(b.takeover.fromLogger) || null, at: clip(b.takeover.at, 40), ...(b.takeover.planned ? { planned: true } : {}) } : null,
        // this part ended because the call was moved to another logger (the rest is the next segment)
        movedTo: b.movedTo && typeof b.movedTo === 'object' ? { logger: Number(b.movedTo.logger) || null, at: clip(b.movedTo.at, 40) } : null,
        // a long call cut into recordings of a set length: which part this is, and its neighbours (session keys)
        split: b.split && typeof b.split === 'object' && Number(b.split.index) > 0
          ? { index: Number(b.split.index), every: Number(b.split.every) || null, prev: clip(b.split.prev, 80), next: clip(b.split.next, 80) } : null,
        signalling: b.signalling && typeof b.signalling === 'object' && JSON.stringify(b.signalling).length < 30000 ? b.signalling : null,
        metadataStatus: bib || vrcommand ? 'source' : 'siprec_only', channel: bib ? 'cisco_bib' : vrcommand ? 'bt_vrcommand' : 'siprec',
      },
      quality: {
        endReason: typeof b.endReason === 'string' ? b.endReason : null, heldMs: Number(b.heldMs) || 0,
        streams: audioAt.map((i) => b.streams[i]).map((s) => ({ label: s.label, durationMs: Number(s.durationMs) || 0, stats: s.stats && typeof s.stats === 'object' ? s.stats : null })),
      },
      // archived as delivered, under original/
      originals: streams.map((s, i) => ({ s, i })).filter((x) => x.s.kind === 'original').map(({ s, i }) => ({
        file: b.streams[i].file, label: s.label, sha256: b.streams[i].sha256, bytes: fs.statSync(s.path).size,
      })),
      streams: audioAt.map((i) => [streams[i], i]).map(([s, i]) => ({
        file: b.streams[i].file, label: s.label, role: s.role, aor: s.aor, name: s.name, sha256: b.streams[i].sha256, bytes: fs.statSync(s.path).size,
        // the codec on the wire: newer loggers name it; older ones only in the stream's packet statistics
        codec: [b.streams[i].codec, b.streams[i].stats && b.streams[i].stats.codec].find((c) => ['pcma', 'pcmu', 'g722', 'g729', 'opus'].includes(c)) || null,
        rtpSource: typeof b.streams[i].rtpSource === 'string' ? clip(b.streams[i].rtpSource, 60) : null, // where its audio came from
        // SRTP suite the audio arrived encrypted with (decrypted by the logger), if any
        srtp: b.streams[i].stats && b.streams[i].stats.srtp && typeof b.streams[i].stats.srtp.suite === 'string' ? clip(b.streams[i].stats.srtp.suite, 40) : null,
      })),
    };
    await processing.enqueue(req.recorder, key, dir, job);
    log.info({ recorder: req.recorder.name, session: key }, 'session received — queued for processing and archiving');
    res.status(202).json({ queued: true, files: processing.receivedFiles(job) });
  }));

  // ------------------------------------------------------------ transcription (Auden Oversight)
  const transcriberOnly = (req) => { if (!roles.canTranscribe(req.recorder.role)) throw new HttpError(403, 'Auden Oversight only'); };

  r.get('/transcriber/jobs', wrap(async (req, res) => {
    transcriberOnly(req);
    const [jobs, pace, m] = await Promise.all([
      transcription.claim(req.recorder, req.query.limit, null, null, req.query.reclaim === '1'),
      transcription.capturePace(req.recorder),
      settings.get('processing'),
    ]);
    res.set('Cache-Control', 'no-store');
    // policy: Capture decides whether call audio may leave for a cloud model; Oversight uses only local ones when not
    res.json({ jobs, pace, policy: { cloud: m.transcriptionCloud === true } });
  }));

  r.get('/transcriber/jobs/:id/audio/:file', wrap(async (req, res) => {
    transcriberOnly(req);
    const full = await transcription.audioPath(req.recorder, req.params.id, req.params.file);
    if (!full) throw new HttpError(404, 'audio not found');
    res.set('Content-Type', 'audio/wav');
    res.set('Cache-Control', 'no-store');
    await pipeline(fs.createReadStream(full), res);
  }));

  r.post('/transcriber/jobs/:id', express.json({ limit: '8mb' }), wrap(async (req, res) => {
    transcriberOnly(req);
    res.json(await transcription.complete(req.recorder, req.params.id, req.body));
  }));

  // ------------------------------------------------------------ review (Auden Oversight)
  const reviewerOnly = (req) => { if (!roles.canReview(req.recorder.role)) throw new HttpError(403, 'Auden Oversight only'); };

  r.get('/review/recordings', wrap(async (req, res) => {
    reviewerOnly(req);
    res.set('Cache-Control', 'no-store');
    res.json(await reviewFeed.list(req.recorder, req.query));
  }));

  r.get('/review/people', wrap(async (req, res) => {
    reviewerOnly(req);
    res.set('Cache-Control', 'no-store');
    res.json(await reviewFeed.people(req.recorder, req.query));
  }));

  r.get('/review/recordings/:id/audio', wrap(async (req, res) => {
    reviewerOnly(req);
    const out = await reviewFeed.audio(req.recorder, req.params.id);
    if (out.error) throw new HttpError(out.status || 400, out.error);
    res.set('Cache-Control', 'private, no-store');
    res.sendFile(out.file, { headers: { 'Content-Type': 'audio/wav' } });
  }));

  r.get('/review/recordings/:id', wrap(async (req, res) => {
    reviewerOnly(req);
    res.set('Cache-Control', 'no-store');
    res.json(await reviewFeed.load(req.recorder, req.params.id));
  }));

  r.get('/review/preserved', wrap(async (req, res) => {
    reviewerOnly(req);
    res.set('Cache-Control', 'no-store');
    res.json(await reviewFeed.preservedIds(req.recorder, req.query.ids));
  }));

  r.post('/review/preserve', wrap(async (req, res) => {
    reviewerOnly(req);
    res.json(await reviewFeed.preserve(req.recorder, req.body || {}));
  }));

  // ------------------------------------------------------------ import servers
  const importerOnly = (req) => { if (req.recorder.role !== 'importer') throw new HttpError(403, 'import servers only'); };

  /** What this importer should pull: enabled integrations assigned to it, with settings, secrets and resume points. */
  r.get('/importer/jobs', wrap(async (req, res) => {
    importerOnly(req);
    const allowed = Array.isArray(req.recorder.import_types) && req.recorder.import_types.length
      ? req.recorder.import_types
      : (req.recorder.import_type ? [req.recorder.import_type] : null);
    const { rows } = await db().query(
      `SELECT i.id, i.type, i.name, i.enabled, i.config, i.secrets, i.org_unit_id, i.updated_at,
              COALESCE((SELECT jsonb_object_agg(c.stream, c.cursor) FROM import_cursors c WHERE c.integration_id = i.id), '{}'::jsonb) AS cursors
       FROM integrations i WHERE i.importer_id = $1 AND i.enabled
         AND ($2::text[] IS NULL OR i.type = ANY($2::text[]))
       ORDER BY i.id`, [req.recorder.id, allowed],
    );
    const jobs = [];
    for (const i of rows) {
      if (!types.importEnabled(i.type, i.config)) continue;
      // identities mapped on this integration: connectors that capture "mapped users only" need them
      const { rows: ids } = await db().query(
        'SELECT kind, value FROM trader_identities WHERE integration_id = $1 AND valid_to IS NULL ORDER BY kind, value', [i.id],
      );
      jobs.push({
        id: i.id, type: i.type, name: i.name, config: i.config, secrets: secretsSvc.open(i.secrets),
        cursors: i.cursors, mappedIdentities: ids, signature: `${i.updated_at.toISOString()}:${ids.length}`,
      });
    }
    res.set('Cache-Control', 'no-store');
    res.json({ importer: { id: req.recorder.id, name: req.recorder.name, mode: req.recorder.mode }, jobs });
  }));

  r.put('/importer/cursors/:iid/:stream', express.json({ limit: '1mb' }), wrap(async (req, res) => {
    importerOnly(req);
    const integ = await assignedIntegration(req.recorder, req.params.iid);
    const stream = String(req.params.stream);
    if (!/^[a-z0-9_-]{1,40}$/i.test(stream)) throw new HttpError(400, 'bad stream name');
    if (!req.body || typeof req.body.cursor !== 'object' || req.body.cursor === null) throw new HttpError(400, 'cursor object required');
    await db().query(
      `INSERT INTO import_cursors (integration_id, stream, cursor) VALUES ($1,$2,$3)
       ON CONFLICT (integration_id, stream) DO UPDATE SET cursor = EXCLUDED.cursor, updated_at = now()`, [integ.id, stream, req.body.cursor],
    );
    res.json({ ok: true });
  }));

  r.post('/importer/status/:iid', express.json({ limit: '256kb' }), wrap(async (req, res) => {
    importerOnly(req);
    const integ = await assignedIntegration(req.recorder, req.params.iid);
    const b = req.body || {};
    const state = ['connected', 'degraded', 'error'].includes(b.state) ? b.state : 'degraded';
    const st = {
      state, detail: clip(b.detail, 500), importer: req.recorder.name, at: new Date().toISOString(),
      lastSuccessAt: b.lastSuccessAt ? clip(b.lastSuccessAt, 40) : (integ.import_status && integ.import_status.lastSuccessAt) || null,
      streams: b.streams && typeof b.streams === 'object' ? Object.fromEntries(Object.entries(b.streams).slice(0, 10).map(([k, v]) => [clip(k, 40), {
        imported: Number(v && v.imported) || 0, skipped: Number(v && v.skipped) || 0, errors: Number(v && v.errors) || 0,
        lastError: v && v.lastError ? clip(v.lastError, 300) : null, cursor: v && v.cursor ? clip(v.cursor, 60) : null,
      }])) : {},
    };
    await db().query(
      'UPDATE integrations SET status = $2, status_detail = $3, last_seen_at = now(), import_status = $4 WHERE id = $1',
      [integ.id, state, st.detail, st],
    );
    res.json({ ok: true });
  }));

  r.post('/importer/known', express.json({ limit: '2mb' }), wrap(async (req, res) => {
    importerOnly(req);
    const integ = await assignedIntegration(req.recorder, req.body && req.body.integrationId);
    const refs = (Array.isArray(req.body.sourceRefs) ? req.body.sourceRefs : []).slice(0, 5000).map((x) => String(x).slice(0, 300));
    const { rows } = await db().query('SELECT source_ref FROM recordings WHERE integration_id = $1 AND source_ref = ANY($2::text[])', [integ.id, refs]);
    res.json({ known: rows.map((x) => x.source_ref) });
  }));

  /** A chat delivery: creates the conversation record or appends the new messages to it. */
  r.post('/chats/:key', express.json({ limit: '20mb' }), wrap(async (req, res) => {
    importerOnly(req);
    const key = req.params.key;
    if (!KEY_RE.test(key)) throw new HttpError(400, 'bad session key');
    const recId = req.recorder.id;
    const b = req.body || {};
    const integ = await assignedIntegration(req.recorder, b.integrationId);
    const dir = sessionDir(recId, key);
    const fileOf = (name, sha) => {
      if (!FILE_RE.test(name || '')) throw new HttpError(400, `bad file name ${name}`);
      const file = path.join(dir, name);
      if (!fs.existsSync(file)) throw new HttpError(409, `file ${name} has not been uploaded`);
      if (!verifyHash(file, sha)) throw new HttpError(422, `hash mismatch for ${name}`);
      return file;
    };
    if (!b.batch || !/^chat-/.test(b.batch.file || '')) throw new HttpError(400, 'batch file (chat-….json) required');
    const batchPath = fileOf(b.batch.file, b.batch.sha256);
    const attachments = (Array.isArray(b.attachments) ? b.attachments : []).slice(0, 500).map((a) => ({
      label: clip(a.label, 60), path: fileOf(a.file, a.sha256), name: clip(a.name, 255) || a.file, contentType: clip(a.contentType, 100),
    }));
    const sourceRef = clip(b.sourceRef, 300);
    if (!sourceRef) throw new HttpError(400, 'sourceRef required');
    // the messages are read from the archived batch file itself, so the database matches the evidence exactly
    let batch;
    try { batch = JSON.parse(fs.readFileSync(batchPath, 'utf8')); } catch { throw new HttpError(400, 'batch file is not valid JSON'); }
    if (!Array.isArray(batch.messages)) throw new HttpError(400, 'batch file has no messages array');
    const out = await ingestChat({
      integrationId: integ.id, sourceRef, channel: clip(b.channel, 40), subject: clip(b.subject, 500),
      recorderId: recId, defaultOrgUnitId: integ.org_unit_id, participants: participantsOf(b.participants),
      localParty: clip(b.localParty, 300), remoteParty: clip(b.remoteParty, 300),
      batch: { path: batchPath }, messages: batch.messages, attachments, source: batch.conversation || null,
    });
    fs.rmSync(dir, { recursive: true, force: true });
    log.info({ importer: req.recorder.name, session: key, uuid: out.uuid, added: out.added, created: !!out.created }, 'chat batch archived');
    res.status(out.created ? 201 : 200).json(out);
  }));

  return r;
};

module.exports.newToken = (recorderId) => {
  const token = `rec_${recorderId}_${crypto.randomBytes(24).toString('base64url')}`;
  return { token, hash: sha256(token), hint: token.slice(-4) };
};
module.exports.applyUpgradeHealth = applyUpgradeHealth;
