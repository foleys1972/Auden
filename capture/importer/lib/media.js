'use strict';
/**
 * Audio conversion with ffmpeg: platform files (M4A, MP4, MP3, Opus, stereo WAV …) become the archive's
 * 16-bit PCM WAV streams. A two-channel file (e.g. agent / customer) is split into one stream per channel.
 * The platform's original file is archived as well, unchanged.
 */
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');

function findTool(name, configured) {
  if (configured) return configured;
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  const local = path.join(ROOT, exe);
  return fs.existsSync(local) ? local : exe;
}

/** Runs a tool; `input` (e.g. a passphrase) is written to its stdin so it never shows in the process list. */
function run(bin, args, timeoutMs = 30 * 60000, input = null) {
  return new Promise((resolve, reject) => {
    const child = execFile(bin, args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`${path.basename(bin)} failed: ${(stderr || err.message).toString().split(/\r?\n/).filter(Boolean).slice(-3).join(' | ')}`));
      resolve(stdout.toString());
    });
    if (child.stdin) child.stdin.end(input == null ? '' : String(input));
  });
}

class Media {
  constructor({ ffmpegPath, ffprobePath } = {}) {
    this.ffmpeg = findTool('ffmpeg', ffmpegPath);
    this.ffprobe = findTool('ffprobe', ffprobePath);
  }

  /** @returns {Promise<{channels:number, durationMs:number, hasAudio:boolean}>} */
  async probe(file) {
    const out = JSON.parse(await run(this.ffprobe, ['-v', 'error', '-show_entries', 'stream=codec_type,channels:format=duration', '-of', 'json', file], 120000));
    const a = (out.streams || []).find((s) => s.codec_type === 'audio');
    return { channels: a ? Number(a.channels) || 1 : 0, hasAudio: !!a, durationMs: Math.round(Number((out.format || {}).duration || 0) * 1000) };
  }

  /**
   * Converts to mono PCM WAV streams in outDir.
   * @param {string} input
   * @param {string} outDir
   * @param {{sampleRate?:number, split?:boolean}} [o]  split: one stream per channel when the file is stereo
   * @returns {Promise<Array<{label:string, file:string, path:string, channel:number|null}>>}
   */
  async toStreams(input, outDir, { sampleRate = 16000, split = true } = {}) {
    const info = await this.probe(input);
    if (!info.hasAudio) throw new Error(`${path.basename(input)} has no audio track`);
    fs.mkdirSync(outDir, { recursive: true });
    const common = ['-ar', String(sampleRate), '-c:a', 'pcm_s16le', '-f', 'wav'];
    if (split && info.channels === 2) {
      const l = path.join(outDir, 'stream-1.wav');
      const r = path.join(outDir, 'stream-2.wav');
      await run(this.ffmpeg, ['-nostdin', '-y', '-loglevel', 'error', '-i', input, '-vn',
        '-filter_complex', '[0:a]channelsplit=channel_layout=stereo[l][r]',
        '-map', '[l]', ...common, l, '-map', '[r]', ...common, r]);
      return [{ label: '1', file: 'stream-1.wav', path: l, channel: 1 }, { label: '2', file: 'stream-2.wav', path: r, channel: 2 }];
    }
    const out = path.join(outDir, 'stream-1.wav');
    await run(this.ffmpeg, ['-nostdin', '-y', '-loglevel', 'error', '-i', input, '-vn', '-ac', '1', ...common, out]);
    return [{ label: '1', file: 'stream-1.wav', path: out, channel: null }];
  }
}

/** WebVTT (Zoom transcripts) → transcript segments. */
function parseVtt(text) {
  const segs = [];
  const toMs = (t) => {
    const m = /(?:(\d+):)?(\d{2}):(\d{2})[.,](\d{3})/.exec(t);
    return m ? ((Number(m[1] || 0) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000 + Number(m[4]) : 0;
  };
  for (const block of String(text).replace(/\r/g, '').split(/\n\n+/)) {
    const lines = block.split('\n').filter(Boolean);
    const i = lines.findIndex((l) => l.includes('-->'));
    if (i < 0) continue;
    const [a, b] = lines[i].split('-->');
    let body = lines.slice(i + 1).join(' ').trim();
    if (!body) continue;
    let speaker = null;
    const sm = /^([^:]{1,80}):\s+(.*)$/.exec(body); // Zoom writes "Name: text"
    if (sm) { speaker = sm[1].trim(); body = sm[2]; }
    segs.push({ startMs: toMs(a), endMs: toMs(b), speaker, text: body });
  }
  return segs;
}

module.exports = { Media, parseVtt, run, findTool };
