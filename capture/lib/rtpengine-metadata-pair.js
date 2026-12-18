'use strict';

const fs = require('fs');
const path = require('path');
const { normalizeVolumePath, joinVolume, dirnameVolume } = require('./volume-path');
const { getMetadataSearchDirs } = require('./rtpengine-recording-dirs');

/**
 * rtpengine pairs `rtpengine-meta-<stem>.txt` with `<stem>.pcap` (same stem as PCAP basename without ext).
 * Optional GUI folders (`getMetadataSearchDirs`) are searched first when PCAP and metadata live on different paths.
 * @param {string} pcapPath absolute or relative path to a .pcap file
 * @returns {{ path: string, text: string } | null}
 */
function findMetadataForPcap(pcapPath) {
  const pcapAbs = normalizeVolumePath(path.resolve(pcapPath));
  const stem = path.basename(pcapAbs, path.extname(pcapAbs));
  const metaName = `rtpengine-meta-${stem}.txt`;

  for (const metaDir of getMetadataSearchDirs()) {
    const candidate = joinVolume(metaDir, metaName);
    if (!fs.existsSync(candidate)) continue;
    try {
      const text = fs.readFileSync(candidate, 'utf8');
      return { path: candidate, text };
    } catch {
      /* try next */
    }
  }

  let dir = dirnameVolume(pcapAbs);
  for (let depth = 0; depth < 16; depth++) {
    const candidates = [joinVolume(dir, 'metadata', metaName), joinVolume(dir, metaName)];
    for (const metaPath of candidates) {
      const resolved = normalizeVolumePath(path.resolve(metaPath));
      if (!fs.existsSync(resolved)) continue;
      try {
        const text = fs.readFileSync(resolved, 'utf8');
        return { path: resolved, text };
      } catch {
        /* try next */
      }
    }
    const parent = dirnameVolume(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function trimText(s, maxLen) {
  if (!s || s.length <= maxLen) return s;
  return `${s.slice(0, maxLen)}\n… [truncated]`;
}

/**
 * Pair each PCAP with metadata/rtpengine-meta-<stem>.txt and merge into notes (SIPREC XML + rtpengine sidecar).
 * @returns {{ notes: string|null, metaFiles: string[] }}
 */
function mergeRtpengineMetadataIntoNotes(pcapPaths, existingNotes, maxPerFile) {
  const max = maxPerFile != null ? maxPerFile : 8000;
  const blocks = [];
  const metaFiles = [];
  for (const p of pcapPaths) {
    const pair = findMetadataForPcap(p);
    if (pair) {
      metaFiles.push(path.basename(pair.path));
      blocks.push(
        `--- rtpengine metadata (${path.basename(p)}) — ${path.basename(pair.path)} ---\n${trimText(pair.text, max)}`
      );
    }
  }
  if (!blocks.length) {
    return { notes: existingNotes || null, metaFiles: [] };
  }
  const extra = blocks.join('\n\n');
  let notes;
  if (existingNotes && String(existingNotes).trim()) {
    notes = `${existingNotes}\n\n${extra}`;
  } else {
    notes = extra;
  }
  return { notes, metaFiles };
}

module.exports = { findMetadataForPcap, mergeRtpengineMetadataIntoNotes };
