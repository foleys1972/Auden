'use strict';

const fs = require('fs');
const path = require('path');
const config = require('config');

function projectRoot() {
  return path.join(__dirname, '..');
}

function isGenericFfmpegConfig(v) {
  if (!v) return true;
  const s = String(v).trim();
  if (s === 'ffmpeg' || s === 'ffmpeg.exe') return true;
  return false;
}

/**
 * Resolved ffmpeg binary path for post-processing (e.g. PCAP→WAV).
 * Precedence: explicit recordings.ffmpegPath (non-generic) → binary next to app.js (project root) → PATH.
 * Generic config "ffmpeg" / "ffmpeg.exe" still allows project-root discovery (e.g. C:\\Projects\\SIPRec\\ffmpeg.exe).
 */
function getFfmpegPath() {
  let configured;
  if (config.has('recordings.ffmpegPath')) {
    const c = String(config.get('recordings.ffmpegPath') || '').trim();
    if (c) configured = c;
  }
  if (configured && !isGenericFfmpegConfig(configured)) {
    return configured;
  }

  const root = projectRoot();
  const winExe = path.join(root, 'ffmpeg.exe');
  const unixExe = path.join(root, 'ffmpeg');
  if (process.platform === 'win32' && fs.existsSync(winExe)) return winExe;
  if (fs.existsSync(unixExe)) return unixExe;

  if (process.platform === 'win32') return 'ffmpeg.exe';
  return 'ffmpeg';
}

/**
 * ffprobe for duration (PCAP→WAV). Prefer ffprobe.exe next to ffmpeg.exe (same folder as app.js or any explicit ffmpeg path).
 */
function getFfprobePath() {
  const ffmpeg = getFfmpegPath();
  if (/ffmpeg\.exe$/i.test(ffmpeg)) {
    return ffmpeg.replace(/ffmpeg\.exe$/i, 'ffprobe.exe');
  }
  if (/\/ffmpeg$/i.test(ffmpeg)) return ffmpeg.replace(/\/ffmpeg$/i, '/ffprobe');
  if (/\\ffmpeg$/i.test(ffmpeg)) return ffmpeg.replace(/\\ffmpeg$/i, '\\ffprobe');

  const root = projectRoot();
  const winProbe = path.join(root, 'ffprobe.exe');
  const unixProbe = path.join(root, 'ffprobe');
  if (process.platform === 'win32' && fs.existsSync(winProbe)) return winProbe;
  if (fs.existsSync(unixProbe)) return unixProbe;

  return process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe';
}

module.exports = { getFfmpegPath, getFfprobePath };
