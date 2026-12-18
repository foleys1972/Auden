'use strict';

const fs = require('fs');
const path = require('path');
const { storageRoot, registerFile } = require('./services/recording-service');
const { convertPcapsToWav } = require('./pcap-to-wav');
const activity = require('./pcap-ingest-activity');
const {
  getExpandedRecordingDirs,
  resolveExistingScanDirs,
  ensureRecordingMountPointsInDocker,
  isRunningInDocker
} = require('./rtpengine-recording-dirs');
const { walkPcapFiles } = require('./rtpengine-pcap-files');
const { mergeRtpengineMetadataIntoNotes, findMetadataForPcap } = require('./rtpengine-metadata-pair');
const { normalizeVolumePath, mapRtpengineContainerPathToHost } = require('./volume-path');
const {
  isPcapProcessed,
  markPcapPathsProcessed,
  tryBeginPcapPath,
  endPcapPath
} = require('./pcap-processing-registry');
const { extractPcapPathsFromResponse } = require('./rtpengine-response-paths');

const MIN_PCAP_BYTES = 64;

function safeCallIdSegment(callId) {
  return String(callId || 'unknown').replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 120);
}

function callIdHintFromPcapPath(pcapPath) {
  if (typeof pcapPath !== 'string' || !pcapPath.trim()) return null;
  const filename = path.basename(pcapPath.trim());
  const match = filename.match(/^(.*)\.pcap(?:ng)?$/i);
  if (!match || !match[1]) return null;

  let hint = match[1];
  try {
    hint = decodeURIComponent(hint);
  } catch {
    // Keep an undecodable filename as a best-effort hint.
  }
  hint = hint.trim();
  return hint && !/[\\/\0]/.test(hint) ? hint.slice(0, 200) : null;
}

function buildSiprecNotes(opts) {
  const lines = [];
  if (opts.caller && (opts.caller.name || opts.caller.aor)) {
    lines.push(`Caller: ${opts.caller.name || ''} ${opts.caller.aor || ''}`.trim());
  }
  if (opts.callee && (opts.callee.name || opts.callee.aor)) {
    lines.push(`Callee: ${opts.callee.name || ''} ${opts.callee.aor || ''}`.trim());
  }
  const sid = opts.recordingSessionId || opts.sessionId;
  if (sid) {
    lines.push(`SIPREC session_id: ${sid}`);
  }
  const pm = opts.participantMeta;
  if (pm && typeof pm === 'object') {
    if (pm.employeeId) lines.push(`User ID (employee_id): ${pm.employeeId}`);
    if (pm.displayName) lines.push(`Display name: ${pm.displayName}`);
    if (pm.participantPin) lines.push(`Participant PIN: ${pm.participantPin}`);
    if (pm.conferenceGroupId) lines.push(`Meeting / conference_group_id: ${pm.conferenceGroupId}`);
    if (pm.conferenceName) lines.push(`Conference name: ${pm.conferenceName}`);
    if (pm.bridgeId) lines.push(`Bridge ID: ${pm.bridgeId}`);
    if (pm.bridgeName) lines.push(`Bridge name: ${pm.bridgeName}`);
    if (pm.lineLabel) lines.push(`Line label: ${pm.lineLabel}`);
    if (pm.dialIn) lines.push(`Dial-in: ${pm.dialIn}`);
    if (pm.deviceId || pm.deviceAddress) {
      lines.push(`Device: ${[pm.deviceKind, pm.deviceId, pm.deviceAddress].filter(Boolean).join(' / ')}`);
    }
  }
  if (opts.callStartedAt != null && Number.isFinite(Number(opts.callStartedAt))) {
    lines.push(`Call started (SIP, UTC): ${new Date(Number(opts.callStartedAt)).toISOString()}`);
  }
  if (opts.xml && typeof opts.xml === 'string') {
    const max = 6000;
    const xml = opts.xml.length > max ? `${opts.xml.slice(0, max)}\n…` : opts.xml;
    lines.push('SIPREC metadata (XML):');
    lines.push(xml);
  }
  const text = lines.filter(Boolean).join('\n');
  return text || null;
}

function scanRecordingDir(dir, afterMs, callId) {
  if (!dir || typeof dir !== 'string' || !dir.trim()) return [];
  const root = normalizeVolumePath(dir.trim());
  if (!fs.existsSync(root)) return [];
  const all = walkPcapFiles(root);
  const hint = safeCallIdSegment(callId).replace(/_/g, '');
  /** Strip to alphanumerics so filenames like callid%40192.168.1.10 match Call-ID with @ */
  const hintAlnum = hint.replace(/[^a-zA-Z0-9]/g, '');
  const callIdPrefix = String(callId || '')
    .split('@')[0]
    .replace(/[^a-zA-Z0-9]/g, '');
  const now = Date.now();
  /** Inclusive lower bound on mtime: call start minus margin, or anything touched in the last ~15 min (Docker volume mtime quirks). */
  const skew = 60_000;
  const lowerBound = Math.min(afterMs - skew, now - 15 * 60 * 1000);

  function scoreFiles(mtimeFloor) {
    const scored = [];
    const nameAlnum = (n) => n.replace(/[^a-zA-Z0-9]/g, '');
    for (const f of all) {
      if (f.mtimeMs < mtimeFloor) continue;
      const name = f.name;
      const na = nameAlnum(name);
      let score = 1;
      if (hintAlnum.length > 6 && na.includes(hintAlnum)) score = 3;
      else if (callIdPrefix.length >= 8 && na.includes(callIdPrefix)) score = 3;
      else if (callId && name.includes(String(callId).slice(0, 24))) score = 2;
      scored.push({ full: f.full, score, mtime: f.mtimeMs });
    }
    scored.sort((a, b) => b.score - a.score || b.mtime - a.mtime);
    return scored.map((s) => s.full);
  }

  let out = scoreFiles(lowerBound);
  if (!out.length && all.length) {
    out = scoreFiles(0);
  }
  return out;
}

function scanAllRecordingDirs(dirs, afterMs, callId) {
  const seen = new Set();
  const out = [];
  for (const dir of dirs) {
    for (const full of scanRecordingDir(dir, afterMs, callId)) {
      if (!seen.has(full)) {
        seen.add(full);
        out.push(full);
      }
    }
  }
  return out;
}

async function getDefaultOrgId(pool) {
  const { rows } = await pool.query('SELECT id FROM orgs ORDER BY id ASC LIMIT 1');
  if (!rows.length) throw new Error('no organizations in database');
  return rows[0].id;
}

/**
 * PCAP → WAV → DB (shared by call-end ingest and folder watcher).
 */
async function processPcapPathsForRecording({ pool, pcapPaths: rawPaths, notes, callId, externalRef, logger }) {
  let pcapPaths = rawPaths
    .map((p) => normalizeVolumePath(path.resolve(p)))
    .filter((p) => fs.existsSync(p))
    .slice(0, 4);

  const afterDup = pcapPaths.filter((p) => !isPcapProcessed(p));
  if (!afterDup.length && pcapPaths.length) {
    activity.push({
      phase: 'pcap_skip_duplicate',
      callId,
      message: 'PCAP(s) already processed (same path/size/mtime as a prior ingest); skipping duplicate WAV.'
    });
    return { ok: false, reason: 'duplicate' };
  }
  pcapPaths = afterDup;

  const skippedTiny = [];
  pcapPaths = pcapPaths.filter((p) => {
    let sz;
    try {
      sz = fs.statSync(p).size;
    } catch {
      return false;
    }
    if (sz < MIN_PCAP_BYTES) {
      skippedTiny.push({ path: p, size: sz });
      const hint =
        sz <= 24
          ? ' (classic libpcap global header alone is 24 B — no RTP reached this file.)'
          : ' (header-only or truncated; need packet payload for WAV.)';
      activity.push({
        phase: 'pcap_skipped_tiny',
        callId,
        message: `Skipped ${path.basename(p)} (${sz} B) — PCAP too small for decode (< ${MIN_PCAP_BYTES} B).${hint}`
      });
      return false;
    }
    return true;
  });

  if (!pcapPaths.length) {
    if (skippedTiny.length) {
      const metaNames = [];
      for (const s of skippedTiny) {
        const m = findMetadataForPcap(s.path);
        if (m) metaNames.push(path.basename(m.path));
      }
      activity.push({
        phase: 'no_usable_pcap',
        callId,
        message:
          `All PCAPs are empty or too small (< ${MIN_PCAP_BYTES} B) — no RTP packets to decode to WAV. ` +
          (metaNames.length
            ? `Paired rtpengine metadata exists (${metaNames.join(', ')}) — media did not reach rtpengine or recording has no payload.`
            : 'rtpengine created PCAP headers but no packet payload.')
      });
      if (logger) logger.warn({ skippedTiny }, 'recording ingest: no PCAP with packet data');

      for (const s of skippedTiny) {
        const m = findMetadataForPcap(s.path);
        if (!m) continue;
        try {
          const stem = path.basename(s.path, path.extname(s.path)).slice(0, 48);
          const txtName = `meta-${safeCallIdSegment(callId)}-${stem}-${Date.now()}.txt`;
          const txtAbs = path.join(storageRoot(), txtName);
          fs.writeFileSync(txtAbs, m.text, 'utf8');
          const orgId = await getDefaultOrgId(pool);
          const rid = await registerFile(pool, {
            orgId,
            absPath: txtAbs,
            callId: callId || null,
            notes: `rtpengine metadata import (PCAP was ${s.size} B, no WAV). Original PCAP: ${s.path}`,
            durationMs: null,
            externalRef: null
          });
          markPcapPathsProcessed([s.path]);
          activity.push({
            phase: 'metadata_recording_registered',
            callId,
            recordingId: rid,
            message: `Listed in Recordings as ${txtName} (metadata only; PCAP had no RTP).`
          });
          if (logger) logger.info({ recordingId: rid, txtName }, 'metadata-only recording row');
        } catch (e) {
          if (logger) logger.warn(e, 'metadata-only recording failed');
          activity.push({ phase: 'metadata_recording_failed', callId, message: String(e.message || e) });
        }
      }
    }
    return { ok: false, reason: 'no_paths' };
  }

  const locked = [];
  for (const p of pcapPaths) {
    if (!tryBeginPcapPath(p)) {
      for (const q of locked) endPcapPath(q);
      activity.push({
        phase: 'pcap_inflight',
        callId,
        message: 'Another ingest is processing this PCAP path; skipped.'
      });
      return { ok: false, reason: 'inflight' };
    }
    locked.push(p);
  }

  activity.push({
    phase: 'pcap_resolved',
    callId,
    message: `Using ${pcapPaths.length} PCAP file(s)`,
    pcapFiles: pcapPaths.map((p) => path.basename(p))
  });

  const metaMerge = mergeRtpengineMetadataIntoNotes(pcapPaths, notes);
  if (metaMerge.metaFiles.length) {
    activity.push({
      phase: 'rtpengine_meta_paired',
      callId,
      message: `Matched ${metaMerge.metaFiles.length} rtpengine metadata file(s) to PCAP(s) by filename stem (metadata/rtpengine-meta-<stem>.txt)`,
      metaFiles: metaMerge.metaFiles
    });
  }
  const notesForDb = metaMerge.notes;

  const root = storageRoot();
  const wavName = `${safeCallIdSegment(callId)}-${Date.now()}.wav`;
  const wavAbs = path.join(root, wavName);

  let conv;
  try {
    conv = await convertPcapsToWav(pcapPaths, wavAbs, logger, {
      onProgress: (evt) => {
        activity.push({
          callId,
          ...evt
        });
      }
    });
  } catch (e) {
    activity.push({
      phase: 'convert_failed',
      callId,
      message: String(e.message || e)
    });
    if (logger) logger.error(e, 'recording ingest: conversion threw');
    for (const q of locked) endPcapPath(q);
    return { ok: false, reason: 'convert_throw' };
  }
  if (!conv.ok) {
    activity.push({
      phase: 'convert_failed',
      callId,
      message: 'ffmpeg could not decode PCAP to WAV (see prior ffmpeg_error lines)'
    });
    if (logger) logger.error({ pcapPaths }, 'recording ingest: ffmpeg could not decode PCAP to WAV');
    for (const q of locked) endPcapPath(q);
    return { ok: false, reason: 'convert_failed' };
  }

  let id;
  try {
    const orgId = await getDefaultOrgId(pool);
    id = await registerFile(pool, {
      orgId,
      absPath: wavAbs,
      callId: callId || null,
      notes: notesForDb,
      durationMs: conv.durationMs,
      externalRef
    });
  } catch (e) {
    activity.push({
      phase: 'db_failed',
      callId,
      message: `WAV written but DB insert failed: ${String(e.message || e)}`
    });
    if (logger) logger.error(e, 'recording ingest: registerFile failed');
    for (const q of locked) endPcapPath(q);
    return { ok: false, reason: 'db_failed' };
  }

  markPcapPathsProcessed(pcapPaths);
  for (const q of locked) endPcapPath(q);

  activity.push({
    phase: 'db_registered',
    callId,
    recordingId: id,
    message: `Registered WAV ${wavName} (${conv.durationMs != null ? conv.durationMs + ' ms' : 'duration n/a'})`
  });
  if (logger) {
    logger.info({ recordingId: id, wavName, durationMs: conv.durationMs }, 'recording ingest: WAV registered');
  }
  return { ok: true, recordingId: id };
}

/**
 * After rtpengine delete: locate PCAP(s), decode to WAV under storage root, insert DB row with SIPREC notes.
 */
async function ingestRtpengineRecording({ opts, rtpengineDeleteResponse, logger }) {
  let pool;
  try {
    pool = require('./db').getPool();
  } catch (e) {
    if (logger) logger.warn({ err: e.message }, 'recording ingest skipped (database not ready)');
    activity.push({
      phase: 'skipped',
      callId: opts.callDetails && opts.callDetails['call-id'],
      message: 'Ingest skipped: database not ready'
    });
    return;
  }

  const callId = opts.callDetails && opts.callDetails['call-id'];
  /** Prefer INVITE time; if missing, use ~1h ago so mtime filter is not "last 8 seconds only". */
  const callStartedAt =
    opts.callStartedAt != null && Number.isFinite(opts.callStartedAt)
      ? opts.callStartedAt
      : Date.now() - 60 * 60 * 1000;
  activity.push({
    phase: 'ingest_start',
    callId,
    message: 'Call ended — locating PCAP and converting to WAV'
  });
  const siprecNotes = buildSiprecNotes(opts);
  const externalRef = opts.recordingSessionId ? String(opts.recordingSessionId) : null;

  ensureRecordingMountPointsInDocker(logger);

  const fromOfferAnswer = Array.isArray(opts.rtpengineRecordingPaths) ? opts.rtpengineRecordingPaths : [];
  const mergedRaw = [...new Set([...fromOfferAnswer, ...extractPcapPathsFromResponse(rtpengineDeleteResponse)])];
  const mappedPaths = mergedRaw.map((p) => mapRtpengineContainerPathToHost(p));
  let pcapPaths = mappedPaths.filter((p) => fs.existsSync(p)).slice(0, 4);
  if (logger && fromOfferAnswer.length && pcapPaths.length) {
    logger.info({ fromOfferAnswer, resolved: pcapPaths }, 'recording ingest: using PCAP path(s) from rtpengine offer/answer');
  }
  if (logger && mergedRaw.length && !pcapPaths.length) {
    logger.warn(
      {
        mergedRaw,
        mappedExists: mergedRaw.map((raw, i) => ({
          raw,
          mapped: mappedPaths[i],
          exists: fs.existsSync(mappedPaths[i])
        }))
      },
      'recording ingest: rtpengine path(s) present but not found on host after mount mapping — check SIPREC_HOST_RECORDINGS_ROOT and cwd'
    );
  }

  const expandedCandidates = getExpandedRecordingDirs();
  const { dirs: scanDirs, fallbacks } = resolveExistingScanDirs(expandedCandidates, logger);
  const scanDelayMs = Math.min(
    8000,
    Math.max(
      400,
      Number(process.env.SIPREC_INGEST_SCAN_DELAY_MS) || 1800
    )
  );
  if (!pcapPaths.length && scanDirs.length) {
    await new Promise((r) => setTimeout(r, scanDelayMs));
    pcapPaths = scanAllRecordingDirs(scanDirs, callStartedAt, callId).slice(0, 4);
   if (logger && pcapPaths.length) {
      logger.info({ pcapPaths, scanDirs }, 'recording ingest: using PCAP(s) from recording dir scan');
    }
  }

  if (!pcapPaths.length && logger && scanDirs.length) {
    let totalPcapFiles = 0;
    for (const d of scanDirs) {
      totalPcapFiles += walkPcapFiles(d).length;
    }
    logger.warn(
      { scanDirs, totalPcapFilesSeenInDirs: totalPcapFiles },
      totalPcapFiles === 0
        ? 'recording ingest: no .pcap files under scan dirs (rtpengine may not be writing to this bind mount, or RTP never arrived)'
        : 'recording ingest: pcaps exist but none matched this call (mtime/Call-ID filter); see scanRecordingDir'
    );
  }

  if (!pcapPaths.length) {
    const inDocker = isRunningInDocker();
    const hint =
      scanDirs.length === 0
        ? inDocker
          ? 'Inside the siprec container, none of the configured paths exist on disk. Ensure docker-compose mounts siprec-recordings:/recordings and rtpengine-tmp:/rtpengine-tmp on the siprec service (same named volumes as rtpengine), then recreate: docker compose up -d --force-recreate siprec. Verify: docker exec siprec-app ls -la /recordings /rtpengine-tmp/pcaps'
          : process.platform === 'win32'
            ? 'On Windows without Docker, paths like /recordings do not exist — set SIPREC_RTPENGINE_RECORDING_DIRS to semicolon-separated host folders where rtpengine writes PCAPs, or run SIPRec in Docker with the same volumes as rtpengine.'
            : 'Set recordings.rtpengineRecordingDirs and mount the same Docker volumes on siprec (e.g. rtpengine-tmp → /rtpengine-tmp).'
        : 'No .pcap files under configured dirs, or rtpengine delete did not return paths. If PCAPs exist on disk, confirm they appear under the scanned folders.';
    activity.push({
      phase: 'no_pcap',
      callId,
      message: `No PCAP files found for this call. ${hint}`
    });
    if (logger) {
      logger.info(
        {
          callId,
          scanDirs: scanDirs.length ? scanDirs : '(unset)',
          expandedCandidates,
          fallbacks: fallbacks && fallbacks.length ? fallbacks : undefined,
          platform: process.platform,
          inDocker
        },
        'recording ingest: no PCAP from rtpengine delete response and no matching files in rtpengine recording dirs'
      );
    }
    return;
  }

  await processPcapPathsForRecording({
    pool,
    pcapPaths,
    notes: siprecNotes,
    callId,
    externalRef,
    logger
  });
}

module.exports = {
  ingestRtpengineRecording,
  processPcapPathsForRecording,
  buildSiprecNotes,
  extractPcapPathsFromResponse,
  callIdHintFromPcapPath
};
