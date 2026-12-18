'use strict';
/**
 * Archive audio encodings, and decoding them again for replay. Uses ffmpeg.
 *
 *   pcm16  WAV, 16-bit linear PCM. Lossless, what the logger writes. 128 kbit/s per side.
 *   g711   WAV, G.711 A-law or µ-law: the call's own codec, 8 bits per sample. Half the size of PCM and,
 *          when the call used that law, the audio bit for bit as it crossed the network.
 *   flac   FLAC: lossless compression of the PCM. Typically 40–60% of PCM for speech.
 *   opus   Ogg Opus at a set bit rate: lossy but excellent for speech, about a tenth of PCM at 16 kbit/s.
 *
 * Analysis (speech check) and transcription always run on the PCM before encoding; replay decodes
 * back to PCM after the archived file's hash has been checked.
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const config = require('../config');

const ENCODINGS = {
  pcm16: { ext: '.wav', contentType: 'audio/wav', label: 'WAV 16-bit PCM (lossless, as recorded)' },
  g711: { ext: '.wav', contentType: 'audio/wav', label: 'WAV G.711 (the call\'s own codec, half the size)' },
  flac: { ext: '.flac', contentType: 'audio/flac', label: 'FLAC (lossless, compressed)' },
  opus: { ext: '.opus', contentType: 'audio/ogg', label: 'Opus (compressed, smallest)' },
};

let found = null;
/** ffmpeg: SIPREC_FFMPEG, console.ffmpegPath in the config, ffmpeg.exe in the install folder, then PATH. */
function ffmpegPath() {
  if (found) return found;
  // ffmpeg.exe next to the console files, or next to siprec-node.exe when the app runs the console
  const roots = [require('../paths').APP_ROOT, path.dirname(process.execPath)];
  const cfg = config.get('console') || {};
  const candidates = [process.env.SIPREC_FFMPEG, cfg.ffmpegPath, ...roots.map((r) => path.join(r, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'))].filter(Boolean);
  found = candidates.find((c) => fs.existsSync(c)) || (process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  return found;
}

function run(args, timeoutMs = 600000) {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpegPath(), ['-nostdin', '-y', '-loglevel', 'error', ...args], { windowsHide: true });
    try { require('os').setPriority(p.pid, require('os').constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* not allowed: normal */ } // live calls first
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    const t = setTimeout(() => { p.kill(); reject(new Error('ffmpeg timed out')); }, timeoutMs);
    p.on('error', (e) => { clearTimeout(t); reject(new Error(`ffmpeg could not be started (${ffmpegPath()}): ${e.message}`)); });
    p.on('close', (code) => { clearTimeout(t); if (code === 0) resolve(); else reject(new Error(`ffmpeg failed: ${err.trim().split('\n').pop() || `exit ${code}`}`)); });
  });
}

/**
 * Encodes one archive stream (a 16-bit PCM WAV) for the archive.
 * @param {{path:string, label:string, info:{channels:number, sampleRate:number, durationMs:number}}} s
 * @param {'pcm16'|'g711'|'flac'|'opus'} encoding
 * @param {{law?:'alaw'|'mulaw', opusKbps?:number, dir:string}} o
 * @returns stream with path, ext, contentType, codec (and the PCM info kept for duration)
 */
async function encode(s, encoding, o) {
  if (encoding === 'pcm16' || !ENCODINGS[encoding]) return { ...s, ext: '.wav', contentType: 'audio/wav', codec: 'pcm_s16le' };
  const e = ENCODINGS[encoding];
  const out = path.join(o.dir, `enc-${s.label}${e.ext}`);
  let codec;
  let args;
  if (encoding === 'g711') {
    codec = o.law === 'mulaw' ? 'pcm_mulaw' : 'pcm_alaw';
    args = ['-i', s.path, '-c:a', codec, '-ar', '8000', '-f', 'wav', out]; // G.711 is 8 kHz: a 16 kHz G.722 recording is resampled
  } else if (encoding === 'flac') {
    codec = 'flac';
    args = ['-i', s.path, '-c:a', 'flac', '-compression_level', '8', out];
  } else {
    codec = 'opus';
    const kbps = (o.opusKbps || 16) * (s.info.channels || 1);
    args = ['-i', s.path, '-c:a', 'libopus', '-b:a', `${kbps}k`, '-application', 'voip', out];
  }
  await run(args);
  return { ...s, path: out, ext: e.ext, contentType: e.contentType, codec };
}

/** Decodes an archived file to 16-bit PCM WAV (for replay). Returns the input itself if it already is. */
async function toPcm(file, codec, out) {
  if (!codec || codec === 'pcm_s16le') return file;
  await run(['-i', file, '-c:a', 'pcm_s16le', '-f', 'wav', out], 300000);
  return out;
}

module.exports = { ENCODINGS, encode, toPcm, ffmpegPath, run };
