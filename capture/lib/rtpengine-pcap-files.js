'use strict';

const fs = require('fs');
const path = require('path');
const { normalizeVolumePath, joinVolume, isPosixStyleVolumePath } = require('./volume-path');

const DEFAULT_MAX_DEPTH = 24;

function maxDepthFromConfig() {
  try {
    const config = require('config');
    if (config.has('recordings.maxScanDepth')) {
      const n = Number(config.get('recordings.maxScanDepth'));
      if (Number.isFinite(n) && n >= 1) return Math.min(Math.floor(n), 64);
    }
  } catch {
    /* ignore */
  }
  return DEFAULT_MAX_DEPTH;
}

/**
 * Recursively find .pcap / .pcapng under an rtpengine recording root (nested subfolders included).
 */
function walkPcapFiles(rootAbs, options) {
  const cfgDepth = maxDepthFromConfig();
  const maxDepth =
    options && options.maxDepth != null ? options.maxDepth : cfgDepth;
  const out = [];
  const root = normalizeVolumePath(rootAbs);

  function walk(dir, depth) {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = joinVolume(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (/\.pcap(ng)?$/i.test(ent.name)) {
        try {
          const st = fs.statSync(full);
          const relRaw = isPosixStyleVolumePath(root)
            ? path.posix.relative(root, full)
            : path.relative(root, full);
          out.push({
            full,
            name: ent.name,
            rel: relRaw.split(/[/\\]/).join('/'),
            dir,
            size: st.size,
            mtimeMs: st.mtimeMs,
            mtime: new Date(st.mtimeMs).toISOString()
          });
        } catch {
          /* skip */
        }
      }
    }
  }

  if (!fs.existsSync(root)) return [];
  walk(root, 0);
  return out;
}

module.exports = { walkPcapFiles, getMaxScanDepth: maxDepthFromConfig };
