'use strict';

const fs = require('fs');
const path = require('path');
const config = require('config');

function overrideFilePath() {
  const dataDir = config.has('recordings.dataDir') ? String(config.get('recordings.dataDir')) : './data';
  return path.resolve(dataDir, 'recording-dirs-override.json');
}

/**
 * @returns {null | { pcapDirs: string[], metadataDirs: string[] }} null = no override file
 */
function readOverrideFile() {
  const p = overrideFilePath();
  try {
    if (!fs.existsSync(p)) return null;
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!j || typeof j !== 'object') return { pcapDirs: [], metadataDirs: [] };
    let pcapDirs = [];
    let metadataDirs = [];
    if (Array.isArray(j.pcapDirs)) {
      pcapDirs = j.pcapDirs.map((x) => String(x || '').trim()).filter(Boolean);
    }
    if (Array.isArray(j.metadataDirs)) {
      metadataDirs = j.metadataDirs.map((x) => String(x || '').trim()).filter(Boolean);
    }
    if (!pcapDirs.length && Array.isArray(j.dirs)) {
      pcapDirs = j.dirs.map((x) => String(x || '').trim()).filter(Boolean);
    }
    return { pcapDirs, metadataDirs };
  } catch {
    return { pcapDirs: [], metadataDirs: [] };
  }
}

function writeOverrideFile({ pcapDirs, metadataDirs }, logger) {
  const p = overrideFilePath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const pd = Array.isArray(pcapDirs) ? pcapDirs.map((x) => String(x || '').trim()).filter(Boolean) : [];
  const md = Array.isArray(metadataDirs) ? metadataDirs.map((x) => String(x || '').trim()).filter(Boolean) : [];
  fs.writeFileSync(p, JSON.stringify({ pcapDirs: pd, metadataDirs: md }, null, 2), 'utf8');
  if (logger) {
    logger.info({ path: p, pcapDirs: pd.length, metadataDirs: md.length }, 'recording dirs override saved');
  }
}

module.exports = { overrideFilePath, readOverrideFile, writeOverrideFile };
