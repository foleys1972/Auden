'use strict';

const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { normalizeVolumePath } = require('./volume-path');
const {
  getRecordingDirs,
  getExpandedRecordingDirs,
  getExpandedConfigRecordingDirs,
  resolveExistingScanDirs,
  ensureRecordingMountPointsInDocker,
  isRunningInDocker,
  isRecordingDirsOverrideActive
} = require('./rtpengine-recording-dirs');
const { walkPcapFiles, getMaxScanDepth } = require('./rtpengine-pcap-files');

const MAX_EVENTS = 120;
const events = [];

/**
 * Ring buffer of ingest / PCAP→WAV events for the admin UI.
 */
function push(evt) {
  events.unshift({
    id: randomUUID(),
    ts: new Date().toISOString(),
    ...evt
  });
  while (events.length > MAX_EVENTS) events.pop();
}

function recent() {
  return events.slice();
}

function listOneDir(abs) {
  try {
    if (!fs.existsSync(abs)) {
      return { exists: false, files: [], error: null };
    }
  } catch (e) {
    return { exists: false, files: [], error: String(e.message || e) };
  }
  const walked = walkPcapFiles(abs);
  const files = walked.map((f) => ({
    full: f.full,
    name: f.rel,
    size: f.size,
    mtime: f.mtime,
    dir: f.dir,
    tiny: f.size < 64
  }));
  return { exists: true, files, error: null };
}

/**
 * List PCAP files under all configured rtpengine recording dirs (see rtpengine-recording-dirs.js).
 */
function listDirFiles() {
  const roots = getRecordingDirs();
  if (!roots.length) {
    return {
      configured: false,
      dirs: [],
      expandedDirs: [],
      dirStatus: [],
      files: [],
      overrideActive: false,
      scanHint:
        'No recordings.rtpengineRecordingDirs in config. Set them in config/local.json (Docker: include /rtpengine-tmp/pcaps and mount rtpengine-tmp).',
      scanDiagnostics: { maxScanDepth: getMaxScanDepth(), roots: [], expandedRoots: [] }
    };
  }
  ensureRecordingMountPointsInDocker();
  const expanded = getExpandedRecordingDirs();
  const { dirs: scanDirs, fallbacks } = resolveExistingScanDirs(expanded);
  const allFiles = [];
  const seenFull = new Set();
  const dirStatus = [];
  for (const abs of scanDirs) {
    const one = listOneDir(abs);
    const fb = fallbacks.find((f) => f.scanned === abs);
    dirStatus.push({
      path: abs,
      exists: one.exists,
      error: one.error,
      count: one.files ? one.files.length : 0,
      scannedInsteadOf: fb ? fb.configured : undefined
    });
    if (one.files && one.files.length) {
      for (const f of one.files) {
        const key = normalizeVolumePath(f.full || path.join(f.dir || '', path.basename(String(f.name || ''))));
        if (seenFull.has(key)) continue;
        seenFull.add(key);
        allFiles.push(f);
      }
    }
  }
  allFiles.sort((a, b) => (a.mtime < b.mtime ? 1 : -1));
  const firstDir = roots[0] ? normalizeVolumePath(String(roots[0]).trim()) : '';
  let scanHint = null;
  const overrideActive = isRecordingDirsOverrideActive();
  let configFileCount = 0;
  if (overrideActive) {
    const cfgExpanded = getExpandedConfigRecordingDirs();
    const { dirs: cfgScanDirs } = resolveExistingScanDirs(cfgExpanded);
    for (const dir of cfgScanDirs) {
      const one = listOneDir(dir);
      if (one.files && one.files.length) configFileCount += one.files.length;
    }
  }
  if (overrideActive && allFiles.length === 0 && configFileCount > 0) {
    scanHint =
      'A GUI folder override is active, but those paths have no PCAPs. Your config still lists other directories that do contain PCAPs (often /rtpengine-tmp/pcaps). Click "Use config defaults" on this page, or add the folder that actually has the .pcap files.';
  } else if (allFiles.length === 0 && expanded.length && !scanDirs.length) {
    scanHint = isRunningInDocker()
      ? 'Scan paths are still missing after mkdir in container — docker-compose volume mounts are likely not applied to this container. Confirm siprec has siprec-recordings:/recordings and rtpengine-tmp:/rtpengine-tmp, then: docker compose up -d --force-recreate siprec'
      : 'None of the scan paths (or their parents) exist on this machine. Run the siprec container with those paths, or on Windows set SIPREC_RTPENGINE_RECORDING_DIRS to real host folders (semicolon-separated).';
  } else if (fallbacks.length) {
    scanHint =
      'Configured folder(s) were missing; listing and watch use the nearest existing parent (e.g. ' +
      fallbacks.map((f) => `${f.configured} → ${f.scanned}`).join('; ') +
      ').';
  }

  return {
    configured: true,
    dirs: roots.map((d) => normalizeVolumePath(String(d).trim())),
    expandedDirs: expanded,
    scanDirsResolved: scanDirs,
    scanFallbacks: fallbacks,
    dir: firstDir,
    dirStatus,
    files: allFiles,
    overrideActive,
    scanHint,
    scanDiagnostics: {
      maxScanDepth: getMaxScanDepth(),
      roots: roots.map((d) => normalizeVolumePath(String(d).trim())),
      expandedRoots: expanded,
      totalPcapCount: allFiles.length
    }
  };
}

module.exports = { push, recent, listDirFiles };
