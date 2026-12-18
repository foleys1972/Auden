'use strict';

const fs = require('fs');
const path = require('path');
const { normalizeVolumePath } = require('./volume-path');

/** In-memory keys: resolvedPath|size|mtimeMs — avoids duplicate WAV rows when both call-end ingest and folder watcher see the same PCAP. */
const done = new Set();
const inflight = new Set();

function fpKey(absPath) {
  try {
    const st = fs.statSync(absPath);
    return `${normalizeVolumePath(path.resolve(absPath))}|${st.size}|${st.mtimeMs}`;
  } catch {
    return null;
  }
}

function isPcapProcessed(absPath) {
  const k = fpKey(absPath);
  return !!(k && done.has(k));
}

function markPcapPathsProcessed(paths) {
  for (const p of paths) {
    const k = fpKey(p);
    if (k) done.add(k);
  }
  if (done.size > 4000) {
    const arr = [...done];
    done.clear();
    arr.slice(-2000).forEach((x) => done.add(x));
  }
}

function tryBeginPcapPath(absPath) {
  const a = normalizeVolumePath(path.resolve(absPath));
  if (inflight.has(a)) return false;
  inflight.add(a);
  return true;
}

function endPcapPath(absPath) {
  inflight.delete(normalizeVolumePath(path.resolve(absPath)));
}

module.exports = {
  isPcapProcessed,
  markPcapPathsProcessed,
  tryBeginPcapPath,
  endPcapPath
};
