'use strict';

const fs = require('fs');
const path = require('path');
const config = require('config');
const { normalizeVolumePath, joinVolume, dirnameVolume, volumePathsEqual } = require('./volume-path');
const { readOverrideFile } = require('./recording-dirs-override');
const { filterPathsUnderAllowedRoots } = require('./recording-dirs-browse');

/**
 * Multi-path env vars: on Windows use semicolon only — `:` appears in `C:\...` drive letters.
 * On macOS/Linux, `:` or `;` is fine.
 */
function parseEnvPathList(env) {
  if (env == null || !String(env).trim()) return [];
  const s = String(env).trim();
  if (process.platform === 'win32') {
    return s.split(';').map((x) => x.trim()).filter(Boolean);
  }
  return s.split(/[;:]/g).map((x) => x.trim()).filter(Boolean);
}

function isRunningInDocker() {
  try {
    if (fs.existsSync('/.dockerenv')) return true;
    const cg = fs.readFileSync('/proc/self/cgroup', 'utf8');
    return /docker|kubepods|containerd/i.test(cg);
  } catch {
    return false;
  }
}

/** Paths that compose mounts; mkdir -p ensures they exist if image omitted them (safe when a volume is mounted). */
const DOCKER_RECORDING_MOUNT_PATHS = [
  '/recordings',
  '/rtpengine-tmp',
  '/rtpengine-tmp/pcaps',
  '/rtpengine-tmp/metadata',
  '/rtpengine-tmp/tmp'
];

function ensureRecordingMountPointsInDocker(logger) {
  if (!isRunningInDocker()) return;
  for (const p of DOCKER_RECORDING_MOUNT_PATHS) {
    try {
      fs.mkdirSync(p, { recursive: true });
    } catch (e) {
      if (logger) logger.warn({ err: String(e.message || e), p }, 'ensureRecordingMountPointsInDocker');
    }
  }
}

/**
 * Directories from config only (no GUI override).
 * Prefer `recordings.rtpengineRecordingDirs` (array); else `recordings.rtpengineRecordingDir` (string).
 * Also merges `SIPREC_RTPENGINE_RECORDING_DIRS` / `RTPENGINE_RECORDING_DIRS` so host-side Windows runs can point at real folders.
 */
function getConfigRecordingDirs() {
  const out = [];
  if (config.has('recordings.rtpengineRecordingDirs')) {
    const arr = config.get('recordings.rtpengineRecordingDirs');
    if (Array.isArray(arr)) {
      for (const d of arr) {
        const s = String(d || '').trim();
        if (s) out.push(s);
      }
    }
  }
  if (!out.length && config.has('recordings.rtpengineRecordingDir')) {
    const s = String(config.get('recordings.rtpengineRecordingDir') || '').trim();
    if (s) out.push(s);
  }
  for (const p of parseEnvPathList(process.env.SIPREC_RTPENGINE_RECORDING_DIRS || process.env.RTPENGINE_RECORDING_DIRS)) {
    out.push(p);
  }
  return [...new Set(out)];
}

/**
 * Resolved config roots (for validation / browse). Includes missing paths so validation still works after mount.
 */
function getConfigRecordingRootsResolved() {
  return getConfigRecordingDirs().map((d) => normalizeVolumePath(String(d).trim())).filter(Boolean);
}

const DEFAULT_VOLUME_ROOT_CANDIDATES = [
  '/recordings',
  '/rtpengine-tmp',
  '/tmp',
  '/var/spool/rtpengine'
];

function discoverExistingVolumeRoots() {
  const out = [];
  const seen = new Set();
  const extra = [path.join(process.cwd(), 'data'), path.join(process.cwd(), 'recordings')];
  for (const c of [...DEFAULT_VOLUME_ROOT_CANDIDATES, ...extra]) {
    let abs;
    try {
      abs = path.normalize(path.resolve(c));
    } catch {
      continue;
    }
    if (seen.has(abs)) continue;
    try {
      if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
        seen.add(abs);
        out.push(abs);
      }
    } catch {
      /* skip */
    }
  }
  return out;
}

/**
 * Roots used for folder browse + GUI override validation (PCAP + metadata paths).
 * Must include metadata dirs as roots too — e.g. /rtpengine-tmp/metadata is not under /rtpengine-tmp/pcaps.
 */
function getAllowedRootsForBrowseAndSave() {
  const fromRec = getConfigRecordingRootsResolved();
  const fromMeta = getConfigMetadataDirs().map((d) => normalizeVolumePath(String(d).trim())).filter(Boolean);
  const merged = [...new Set([...fromRec, ...fromMeta])];
  if (merged.length) return merged;

  const env = process.env.SIPREC_RTPENGINE_RECORDING_DIRS || process.env.RTPENGINE_RECORDING_DIRS;
  if (env && String(env).trim()) {
    const parts = String(env)
      .split(/[;:]/g)
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length) {
      return parts.map((p) => normalizeVolumePath(p));
    }
  }

  return discoverExistingVolumeRoots();
}

function isRecordingDirsOverrideActive() {
  const raw = readOverrideFile();
  if (raw === null) return false;
  if (!raw.pcapDirs.length) return false;
  const roots = getAllowedRootsForBrowseAndSave();
  const valid = filterPathsUnderAllowedRoots(raw.pcapDirs, roots);
  return valid.length > 0;
}

/**
 * Effective list: GUI override (validated paths under volume mounts) or config.
 */
function getRecordingDirs() {
  const fromConfig = getConfigRecordingDirs();
  const raw = readOverrideFile();
  if (raw === null) return fromConfig;
  if (!raw.pcapDirs.length) return fromConfig;
  const roots = getAllowedRootsForBrowseAndSave();
  const valid = filterPathsUnderAllowedRoots(raw.pcapDirs, roots);
  if (!valid.length) return fromConfig;
  return valid;
}

function getConfigMetadataDirs() {
  const out = [];
  if (config.has('recordings.rtpengineMetadataDirs')) {
    const arr = config.get('recordings.rtpengineMetadataDirs');
    if (Array.isArray(arr)) {
      for (const d of arr) {
        const s = String(d || '').trim();
        if (s) out.push(s);
      }
    }
  }
  for (const p of parseEnvPathList(process.env.SIPREC_RTPENGINE_METADATA_DIRS)) {
    out.push(p);
  }
  return [...new Set(out)];
}

/**
 * Directories where `rtpengine-meta-<pcap-stem>.txt` sidecars live (flat filenames).
 * GUI override wins when set; else optional config; else empty (pairing uses walk-up from PCAP path only).
 */
function getMetadataSearchDirs() {
  const roots = getAllowedRootsForBrowseAndSave();
  const raw = readOverrideFile();
  if (raw !== null && raw.metadataDirs.length) {
    const valid = filterPathsUnderAllowedRoots(raw.metadataDirs, roots);
    if (valid.length) return valid;
  }
  const fromConfig = getConfigMetadataDirs();
  /** Same env as PCAP roots (often `.../pcaps;.../metadata`) — search flat rtpengine-meta-*.txt in each. */
  const fromRecordingEnv = parseEnvPathList(process.env.SIPREC_RTPENGINE_RECORDING_DIRS || process.env.RTPENGINE_RECORDING_DIRS);
  const merged = [...new Set([...fromConfig, ...fromRecordingEnv])];
  return filterPathsUnderAllowedRoots(merged, roots);
}

function safeIsDir(abs) {
  try {
    return fs.existsSync(abs) && fs.statSync(abs).isDirectory();
  } catch {
    return false;
  }
}

const CHILD_DIR_NAMES = ['pcaps', 'pcap', 'recordings', 'tmp', 'spool', 'capture'];

/**
 * Expand base paths with common rtpengine subfolders when those subfolders exist on disk.
 * Used for both config defaults and GUI overrides so e.g. /recordings and /recordings/pcaps are both scanned.
 */
function expandRecordingRoots(bases) {
  const out = [];
  const seen = new Set();
  function add(abs) {
    const n = normalizeVolumePath(abs);
    if (seen.has(n)) return;
    seen.add(n);
    out.push(n);
  }
  for (const d of bases) {
    const root = normalizeVolumePath(String(d).trim());
    add(root);
    for (const name of CHILD_DIR_NAMES) {
      const sub = joinVolume(root, name);
      if (safeIsDir(sub)) add(sub);
    }
  }
  return out;
}

/**
 * Effective dirs for scanning / watching: GUI override bases or config bases, each expanded with child folders.
 * (Previously, override mode skipped expansion and only watched exact paths — easy to miss PCAPs in subfolders.)
 */
function getExpandedRecordingDirs() {
  const bases = isRecordingDirsOverrideActive() ? getRecordingDirs() : getConfigRecordingDirs();
  return expandRecordingRoots(bases);
}

/** Config-only expansion (for diagnostics when comparing against an active GUI override). */
function getExpandedConfigRecordingDirs() {
  return expandRecordingRoots(getConfigRecordingDirs());
}

/**
 * When a configured leaf (e.g. /rtpengine-tmp/pcaps) does not exist yet but its parent volume mount
 * does (e.g. /rtpengine-tmp), return the parent so chokidar and listing still work. Never falls back to "/".
 */
function resolveExistingScanDirs(candidatePaths, logger) {
  const seen = new Set();
  const dirs = [];
  const fallbacks = [];
  for (const d of candidatePaths) {
    const norm = normalizeVolumePath(String(d).trim());
    if (safeIsDir(norm)) {
      if (!seen.has(norm)) {
        seen.add(norm);
        dirs.push(norm);
      }
      continue;
    }
    let cur = norm;
    let found = null;
    for (let depth = 0; depth < 12; depth++) {
      const parent = dirnameVolume(cur);
      if (!parent || volumePathsEqual(parent, cur)) break;
      if (parent === '/' || parent === '') break;
      if (safeIsDir(parent)) {
        found = parent;
        break;
      }
      cur = parent;
    }
    if (found) {
      fallbacks.push({ configured: norm, scanned: found });
      if (!seen.has(found)) {
        seen.add(found);
        dirs.push(found);
      }
    }
  }
  if (fallbacks.length && logger) {
    logger.info({ fallbacks }, 'recording dirs: configured path missing; scanning/watching nearest existing parent');
  }
  return { dirs, fallbacks };
}

module.exports = {
  getRecordingDirs,
  getConfigRecordingDirs,
  getConfigRecordingRootsResolved,
  getAllowedRootsForBrowseAndSave,
  getExpandedRecordingDirs,
  getExpandedConfigRecordingDirs,
  expandRecordingRoots,
  resolveExistingScanDirs,
  parseEnvPathList,
  isRunningInDocker,
  ensureRecordingMountPointsInDocker,
  isRecordingDirsOverrideActive,
  getMetadataSearchDirs
};
