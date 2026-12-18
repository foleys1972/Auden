'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile, spawn } = require('child_process');
const { promisify } = require('util');
const { getFfmpegPath, getFfprobePath } = require('./ffmpeg-path');

const execFileAsync = promisify(execFile);

function tail(s, n) {
  if (!s || s.length <= n) return s;
  return s.slice(-n);
}

/** Run ffmpeg; resolves with full stderr text (for activity log tail). */
function runFfmpegSpawn(args) {
  return new Promise((resolve, reject) => {
    const bin = getFfmpegPath();
    const child = spawn(bin, args, { windowsHide: true });
    let stderr = '';
    child.stderr.on('data', (d) => {
      stderr += d.toString();
      if (stderr.length > 20000) stderr = stderr.slice(-16000);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(stderr);
      else reject(new Error(tail(stderr, 4000) || `ffmpeg exited ${code}`));
    });
  });
}

async function ffprobeDurationMs(wavPath) {
  const ffprobe = getFfprobePath();
  try {
    const { stdout } = await execFileAsync(
      ffprobe,
      [
        '-v',
        'error',
        '-show_entries',
        'format=duration',
        '-of',
        'default=noprint_wrappers=1:nokey=1',
        wavPath
      ],
      { maxBuffer: 1024 * 1024, windowsHide: true }
    );
    const d = parseFloat(String(stdout).trim(), 10);
    return Number.isFinite(d) ? Math.round(d * 1000) : null;
  } catch {
    return null;
  }
}

/**
 * Decode rtpengine PCAP (RTP) to 16-bit PCM WAV using ffmpeg.
 * @param {object} [options]
 * @param {function({ phase: string, message: string, stderrTail?: string }): void} [options.onProgress]
 * @returns {{ ok: boolean, durationMs?: number|null, error?: Error }}
 */
async function convertPcapToWav(pcapPath, wavPath, logger, options) {
  const onProgress = options && options.onProgress;
  await fs.promises.mkdir(path.dirname(wavPath), { recursive: true });
  const attempts = [
    ['-y', '-i', pcapPath, '-map', '0:a?', '-acodec', 'pcm_s16le', '-ac', '1', '-ar', '8000', wavPath],
    ['-y', '-i', pcapPath, '-map', '0:a?', '-acodec', 'pcm_s16le', wavPath]
  ];
  let lastErr;
  let attemptIdx = 0;
  for (const args of attempts) {
    attemptIdx += 1;
    if (onProgress) {
      onProgress({
        phase: 'ffmpeg',
        message: `PCAP decode attempt ${attemptIdx}/${attempts.length} (${path.basename(pcapPath)})`
      });
    }
    try {
      const ffmpegStderr = await runFfmpegSpawn(args);
      if (fs.existsSync(wavPath) && fs.statSync(wavPath).size > 0) {
        const durationMs = await ffprobeDurationMs(wavPath);
        if (onProgress) {
          onProgress({
            phase: 'ffmpeg_ok',
            message: `Decoded ${path.basename(pcapPath)} → ${path.basename(wavPath)}`,
            stderrTail: tail(ffmpegStderr, 3500)
          });
          onProgress({
            phase: 'ffprobe',
            message: `Duration ${durationMs != null ? durationMs + ' ms' : 'unknown'}`
          });
        }
        return { ok: true, durationMs };
      }
    } catch (e) {
      lastErr = e;
      if (onProgress) {
        onProgress({
          phase: 'ffmpeg_error',
          message: String(e.message || e).slice(0, 2000)
        });
      }
      if (logger) logger.warn({ err: e.message }, 'ffmpeg pcap→wav attempt failed');
    }
  }
  return { ok: false, error: lastErr };
}

async function mergeWavFiles(wavPaths, outPath, logger, onProgress) {
  if (wavPaths.length === 1) {
    await fs.promises.copyFile(wavPaths[0], outPath);
    return ffprobeDurationMs(outPath);
  }
  const args = ['-y'];
  for (const w of wavPaths) args.push('-i', w);
  const n = wavPaths.length;
  const filter = `${wavPaths.map((_, i) => `[${i}:a]`).join('')}amix=inputs=${n}:duration=longest:dropout_transition=0[a]`;
  args.push('-filter_complex', filter, '-map', '[a]', '-acodec', 'pcm_s16le', outPath);
  try {
    if (onProgress) onProgress({ phase: 'ffmpeg_merge', message: `Mixing ${n} WAV leg(s) → ${path.basename(outPath)}` });
    const mergeStderr = await runFfmpegSpawn(args);
    if (onProgress) {
      onProgress({
        phase: 'ffmpeg_merge_ok',
        message: `Mixed ${n} stream(s) → ${path.basename(outPath)}`,
        stderrTail: tail(mergeStderr, 3500)
      });
    }
    return ffprobeDurationMs(outPath);
  } catch (e) {
    if (logger) logger.warn({ err: e.message }, 'ffmpeg merge wavs failed');
    throw e;
  }
}

/**
 * Convert one or more PCAPs to a single WAV (multiple legs are mixed).
 * @param {object} [options]
 * @param {function(object): void} [options.onProgress]
 */
async function convertPcapsToWav(pcapPaths, outWav, logger, options) {
  const onProgress = options && options.onProgress;
  if (!pcapPaths.length) return { ok: false };
  if (pcapPaths.length === 1) {
    return convertPcapToWav(pcapPaths[0], outWav, logger, { onProgress });
  }
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'siprec-pcap-'));
  const tmpWavs = [];
  try {
    for (let i = 0; i < pcapPaths.length; i++) {
      const tw = path.join(tmpDir, `leg${i}.wav`);
      const r = await convertPcapToWav(pcapPaths[i], tw, logger, {
        onProgress:
          onProgress &&
          ((evt) => {
            onProgress({ ...evt, message: `[leg ${i + 1}/${pcapPaths.length}] ${evt.message}` });
          })
      });
      if (r.ok) tmpWavs.push(tw);
    }
    if (!tmpWavs.length) return { ok: false };
    if (tmpWavs.length === 1) {
      await fs.promises.copyFile(tmpWavs[0], outWav);
      const durationMs = await ffprobeDurationMs(outWav);
      if (onProgress) {
        onProgress({
          phase: 'ffprobe',
          message: `Single leg WAV copied · duration ${durationMs != null ? durationMs + ' ms' : 'unknown'}`
        });
      }
      return { ok: true, durationMs };
    }
    const durationMs = await mergeWavFiles(tmpWavs, outWav, logger, onProgress);
    if (onProgress) {
      onProgress({
        phase: 'ffprobe',
        message: `Mixed output duration ${durationMs != null ? durationMs + ' ms' : 'unknown'}`
      });
    }
    return { ok: true, durationMs };
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }
}

module.exports = {
  convertPcapToWav,
  convertPcapsToWav,
  ffprobeDurationMs
};
