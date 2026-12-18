'use strict';

const path = require('path');

/**
 * Docker / Linux paths in config (e.g. /recordings) must NOT be passed through path.resolve() on Windows,
 * or they become C:\recordings and break UI, browse, and metadata pairing vs container paths.
 */

function isPosixStyleVolumePath(str) {
  const s = String(str || '').trim();
  if (!s) return false;
  if (s.startsWith('\\\\')) return false;
  if (/^[A-Za-z]:[\\/]/.test(s)) return false;
  return s.startsWith('/');
}

function normalizeVolumePath(p) {
  const s = String(p || '').trim();
  if (!s) return s;
  if (isPosixStyleVolumePath(s)) {
    return path.posix.normalize(s.replace(/\\/g, '/'));
  }
  return path.normalize(path.resolve(s));
}

function joinVolume(base, ...parts) {
  const b = normalizeVolumePath(base);
  if (!parts.length) return b;
  if (isPosixStyleVolumePath(b)) {
    let out = b;
    for (const seg of parts) {
      const s = String(seg || '').replace(/\\/g, '/');
      if (!s) continue;
      out = path.posix.join(out, s);
    }
    return path.posix.normalize(out);
  }
  return path.join(b, ...parts);
}

function volumePathsEqual(a, b) {
  return normalizeVolumePath(a) === normalizeVolumePath(b);
}

function isUnderVolumeRoots(absPath, roots) {
  const norm = normalizeVolumePath(absPath);
  const list = roots.map((r) => normalizeVolumePath(r));
  for (const root of list) {
    if (norm === root) return true;
    const prefix = root.endsWith('/') ? root : root + '/';
    if (norm.startsWith(prefix)) return true;
  }
  return false;
}

function basenameVolume(p) {
  const n = normalizeVolumePath(p);
  if (isPosixStyleVolumePath(n)) return path.posix.basename(n);
  return path.basename(n);
}

function dirnameVolume(p) {
  const n = normalizeVolumePath(p);
  if (isPosixStyleVolumePath(n)) {
    if (n === '/' || n === '') return n;
    return path.posix.dirname(n);
  }
  return path.dirname(n);
}

/** Longest configured root that matches absPath (for breadcrumbs under overlapping mounts). */
function longestMatchingVolumeRoot(absPath, roots) {
  const norm = normalizeVolumePath(absPath);
  const list = roots.map((r) => normalizeVolumePath(r)).sort((a, b) => b.length - a.length);
  for (const rn of list) {
    if (volumePathsEqual(norm, rn)) return rn;
    const prefix = rn.endsWith('/') ? rn : rn + '/';
    if (norm.startsWith(prefix)) return rn;
  }
  return null;
}

/**
 * rtpengine NG delete responses use container paths (/recordings/pcaps/..., /rtpengine-tmp/...).
 * Windows host Node must map them to the bind-mount folders or fs.existsSync fails and ingest skips files.
 */
function mapRtpengineContainerPathToHost(p) {
  const s = String(p || '').trim();
  if (!s) return s;
  if (process.platform !== 'win32') return s;
  const norm = s.replace(/\\/g, '/');
  // Prefer repo-relative path so Node started from another cwd still maps /recordings/... correctly.
  const defaultWinRecRoot = path.join(__dirname, '..', 'data', 'rtpengine-recordings');
  const recRoot = process.env.SIPREC_HOST_RECORDINGS_ROOT || defaultWinRecRoot;
  const tmpRoot = process.env.SIPREC_HOST_RTPENGINE_TMP_ROOT;
  if (recRoot && /^\/recordings(\/|$)/i.test(norm)) {
    const rest = norm.replace(/^\/recordings\/?/i, '');
    const parts = rest.split('/').filter(Boolean);
    return parts.length ? path.join(path.normalize(recRoot), ...parts) : path.normalize(recRoot);
  }
  if (tmpRoot && /^\/rtpengine-tmp(\/|$)/i.test(norm)) {
    const rest = norm.replace(/^\/rtpengine-tmp\/?/i, '');
    const parts = rest.split('/').filter(Boolean);
    return parts.length ? path.join(path.normalize(tmpRoot), ...parts) : path.normalize(tmpRoot);
  }
  return s;
}

module.exports = {
  isPosixStyleVolumePath,
  normalizeVolumePath,
  joinVolume,
  volumePathsEqual,
  isUnderVolumeRoots,
  basenameVolume,
  dirnameVolume,
  longestMatchingVolumeRoot,
  mapRtpengineContainerPathToHost
};
