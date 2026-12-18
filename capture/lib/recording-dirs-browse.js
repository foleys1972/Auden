'use strict';

const fs = require('fs');
const path = require('path');
const {
  normalizeVolumePath,
  joinVolume,
  volumePathsEqual,
  isUnderVolumeRoots,
  basenameVolume,
  dirnameVolume,
  longestMatchingVolumeRoot
} = require('./volume-path');

function normalizeRoots(roots) {
  return roots.map((r) => normalizeVolumePath(String(r).trim())).filter(Boolean);
}

function isUnderAllowedRoots(absPath, allowedRoots) {
  return isUnderVolumeRoots(absPath, allowedRoots);
}

function filterValidDirs(dirs, allowedRoots) {
  const roots = normalizeRoots(allowedRoots);
  const seen = new Set();
  const out = [];
  for (const d of dirs) {
    let abs;
    try {
      abs = normalizeVolumePath(String(d).trim());
    } catch {
      continue;
    }
    if (!isUnderAllowedRoots(abs, roots)) continue;
    try {
      if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) continue;
    } catch {
      continue;
    }
    if (seen.has(abs)) continue;
    seen.add(abs);
    out.push(abs);
  }
  return out;
}

/** Same as filterValidDirs but does not require dirs to exist (saving Docker paths from Windows host). */
function filterPathsUnderAllowedRoots(dirs, allowedRoots) {
  const roots = normalizeRoots(allowedRoots);
  const seen = new Set();
  const out = [];
  for (const d of dirs) {
    let abs;
    try {
      abs = normalizeVolumePath(String(d).trim());
    } catch {
      continue;
    }
    if (!isUnderAllowedRoots(abs, roots)) continue;
    if (seen.has(abs)) continue;
    seen.add(abs);
    out.push(abs);
  }
  return out;
}

/**
 * Clickable trail for the folder explorer (Volumes → mount → subfolders…).
 */
function buildBreadcrumbs(allowedRoots, currentAbs, atVolumeList) {
  const roots = normalizeRoots(allowedRoots);
  const out = [{ label: 'Volumes', path: '' }];
  if (atVolumeList || !currentAbs) return out;

  const norm = normalizeVolumePath(String(currentAbs));
  const mountRoot = longestMatchingVolumeRoot(norm, roots);
  if (!mountRoot) {
    out.push({ label: norm, path: norm });
    return out;
  }

  const mountLabel = basenameVolume(mountRoot) || mountRoot;
  out.push({ label: mountLabel, path: mountRoot });

  if (volumePathsEqual(norm, mountRoot)) return out;

  let rel = norm.slice(mountRoot.length).replace(/^\/+/, '');
  const parts = rel.split(/[/\\]+/).filter(Boolean);
  let acc = mountRoot;
  for (const p of parts) {
    acc = joinVolume(acc, p);
    out.push({ label: p, path: acc });
  }
  return out;
}

/**
 * List immediate subdirectories of `currentPath` (must be under config roots), or volume roots when path is empty.
 */
function browseUnderRoots(currentPath, configRoots) {
  const roots = normalizeRoots(configRoots);
  if (!roots.length) {
    return {
      error:
        'No volume roots available. Set recordings.rtpengineRecordingDirs in config, or environment variable SIPREC_RTPENGINE_RECORDING_DIRS (use ; between paths on Windows — not : — because of drive letters), or mount Docker volumes such as /recordings.',
      parent: null,
      entries: []
    };
  }

  if (!currentPath || !String(currentPath).trim()) {
    const entries = [];
    for (const r of roots) {
      let existsOnDisk = false;
      try {
        existsOnDisk = fs.existsSync(r) && fs.statSync(r).isDirectory();
      } catch {
        existsOnDisk = false;
      }
      entries.push({
        name: basenameVolume(r) || r,
        path: r,
        isDirectory: true,
        existsOnDisk
      });
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    return {
      error: null,
      parent: null,
      atRoot: true,
      current: null,
      notice: null,
      entries,
      breadcrumbs: buildBreadcrumbs(roots, null, true)
    };
  }

  let abs;
  try {
    abs = normalizeVolumePath(String(currentPath).trim());
  } catch (e) {
    return { error: 'Invalid path', parent: null, entries: [] };
  }

  if (!isUnderAllowedRoots(abs, roots)) {
    return { error: 'Path is outside configured volume mounts', parent: null, entries: [] };
  }

  let existsOnDisk = false;
  try {
    existsOnDisk = fs.existsSync(abs) && fs.statSync(abs).isDirectory();
  } catch {
    existsOnDisk = false;
  }

  let parent = null;
  const isMountRoot = roots.some((r) => volumePathsEqual(r, abs));
  if (!isMountRoot) {
    const d = dirnameVolume(abs);
    if (d && d !== abs && isUnderAllowedRoots(d, roots)) parent = d;
  }

  if (!existsOnDisk) {
    return {
      error: null,
      parent,
      atRoot: false,
      current: abs,
      existsOnDisk: false,
      notice:
        'This path is not present on disk inside this process (volume not mounted or wrong path). Map a host folder to this path in docker-compose for the siprec container, e.g. your-recordings:/recordings, and set recordings.rtpengineRecordingDirs to match. Restart the container after changing mounts.',
      entries: [],
      breadcrumbs: buildBreadcrumbs(roots, abs, false)
    };
  }

  const entries = [];
  let dirents;
  try {
    dirents = fs.readdirSync(abs, { withFileTypes: true });
  } catch (e) {
    return { error: String(e.message || e), parent, entries: [] };
  }

  for (const ent of dirents) {
    if (!ent.isDirectory()) continue;
    if (ent.name === '.' || ent.name === '..') continue;
    const full = joinVolume(abs, ent.name);
    entries.push({
      name: ent.name,
      path: full,
      isDirectory: true,
      existsOnDisk: true
    });
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));

  return {
    error: null,
    parent,
    atRoot: false,
    current: abs,
    existsOnDisk: true,
    notice: null,
    entries,
    breadcrumbs: buildBreadcrumbs(roots, abs, false)
  };
}

module.exports = {
  normalizeRoots,
  isUnderAllowedRoots,
  filterValidDirs,
  filterPathsUnderAllowedRoots,
  buildBreadcrumbs,
  browseUnderRoots
};
