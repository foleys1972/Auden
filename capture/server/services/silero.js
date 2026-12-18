'use strict';
/**
 * Silero VAD: a small neural voice-activity model (github.com/snakers4/silero-vad, MIT licence, the v6.2.3
 * release model in server/models/silero_vad.onnx), run with onnxruntime-node. It tells speech from noise,
 * music, tones and crosstalk far better than an energy detector.
 *
 * Interface (as the official OnnxWrapper): 8 kHz audio in 256-sample chunks (32 ms), each prefixed with the
 * previous 32 samples of context; inputs 'input' [1, 288], 'state' [2, 1, 128], 'sr' (int64 scalar);
 * outputs the speech probability and the next state. 16 kHz uses 512 + 64.
 *
 * Only the stretches the energy detector found sound in (services/speech.js), plus a margin, are run through
 * the model: silence is skipped, which keeps the cost per call low. The speech/no-speech decision follows the
 * official get_speech_timestamps defaults: on at probability 0.5, off below 0.35 for 100 ms, at least 250 ms.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const wav = require('./wav');

const paths = require('../paths');
const MODEL = paths.app('server', 'models', 'silero_vad.onnx');
const MODEL_SHA256 = '1a153a22f4509e292a94e67d6f9b85e8deb25b4988682b7e174c65279d8788e3'; // v6.2.3 release
const THRESHOLD = 0.5;
const NEG_THRESHOLD = 0.35;
const MIN_SPEECH_MS = 250;
const MIN_SILENCE_MS = 100;
const MARGIN_MS = 300;

let loading = null;

/** One shared inference session (loaded on first use; the model file's hash is checked). */
function session() {
  if (!loading) {
    loading = (async () => {
      // a native module: loaded from the console's own node_modules (also when the console runs inside the app)
      const ort = require('module').createRequire(paths.app('package.json'))('onnxruntime-node');
      const buf = fs.readFileSync(MODEL);
      const sha = crypto.createHash('sha256').update(buf).digest('hex');
      if (sha !== MODEL_SHA256) throw new Error(`Silero model file does not match the expected release (sha256 ${sha})`);
      const s = await ort.InferenceSession.create(buf, { intraOpNumThreads: 1, interOpNumThreads: 1, graphOptimizationLevel: 'all' });
      return { ort, s };
    })();
    loading.catch(() => { loading = null; }); // try again next time
  }
  return loading;
}

/** Reads a mono 16-bit WAV's samples. */
function samples(file) {
  const info = wav.info(file);
  if (info.bits !== 16 || info.channels !== 1) throw new Error('Silero needs 16-bit mono audio');
  if (![8000, 16000].includes(info.sampleRate)) throw new Error(`Silero supports 8 and 16 kHz, not ${info.sampleRate} Hz`);
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(info.dataBytes);
    fs.readSync(fd, buf, 0, info.dataBytes, info.dataOffset);
    return { pcm: new Int16Array(buf.buffer, buf.byteOffset, info.dataBytes >> 1), rate: info.sampleRate };
  } finally {
    fs.closeSync(fd);
  }
}

const BATCH = 32; // stretches run through the model together (each keeps its own state)

/**
 * Speech in several streams (e.g. a call's TX and RX), by the model. Every stretch of sound in every stream is a
 * "lane" with its own model state; lanes advance chunk by chunk together, many per inference, so a call costs
 * about as many model runs as its longest stretch rather than the sum of all of them.
 * @param {Array<{file:string, regions:Array<[number, number]>}>} items  regions: [startMs, endMs] with any sound
 * @returns {Promise<Array<{speechMs:number, segments:number}>>} and, on the array, .chunks and .ms
 */
async function speechMany(items) {
  const t0 = Date.now();
  const { ort, s } = await session();
  const results = items.map(() => ({ speechMs: 0, segments: 0, timeline: [] }));
  const lanes = [];
  let rate = null;
  for (let idx = 0; idx < items.length; idx++) {
    const { pcm, rate: r } = samples(items[idx].file);
    if (rate && r !== rate) throw new Error('streams of a call have different sample rates');
    rate = r;
    const toSample = (ms) => Math.max(0, Math.min(pcm.length, Math.round((ms / 1000) * r)));
    const spans = [];
    for (const [a, b] of [...(items[idx].regions || [])].sort((x, y) => x[0] - y[0])) {
      const st = toSample(a - MARGIN_MS);
      const en = toSample(b + MARGIN_MS);
      if (spans.length && st <= spans[spans.length - 1][1]) spans[spans.length - 1][1] = Math.max(spans[spans.length - 1][1], en);
      else spans.push([st, en]);
    }
    for (const [st, en] of spans) lanes.push({ idx, pcm, pos: st, end: en, triggered: false, start: 0, tempEnd: 0, state: null, context: null });
  }
  if (!lanes.length) return Object.assign(results, { chunks: 0, ms: Date.now() - t0 });
  const chunk = rate === 16000 ? 512 : 256;
  const ctxLen = rate === 16000 ? 64 : 32;
  const width = ctxLen + chunk;
  const minSpeech = (MIN_SPEECH_MS / 1000) * rate;
  const minSilence = (MIN_SILENCE_MS / 1000) * rate;
  const sr = new ort.Tensor('int64', BigInt64Array.from([BigInt(rate)]), []);
  const [outName, stateName] = s.outputNames;
  for (const l of lanes) { l.state = [new Float32Array(128), new Float32Array(128)]; l.context = new Float32Array(ctxLen); }
  const close = (l, at) => {
    if (l.triggered && at - l.start >= minSpeech) {
      const a = Math.round((l.start / rate) * 1000);
      const b = Math.round((at / rate) * 1000);
      results[l.idx].speechMs += b - a;
      results[l.idx].segments++;
      results[l.idx].timeline.push([a, b]);
    }
    l.triggered = false;
  };
  let chunks = 0;
  let waiting = lanes.slice();
  while (waiting.length) {
    const live = waiting.filter((l) => l.pos + chunk <= l.end);
    for (const l of waiting) if (l.pos + chunk > l.end) close(l, l.end);
    waiting = live;
    for (let b0 = 0; b0 < live.length; b0 += BATCH) {
      const batch = live.slice(b0, b0 + BATCH);
      const B = batch.length;
      const input = new Float32Array(B * width);
      const state = new Float32Array(2 * B * 128);
      batch.forEach((l, b) => {
        input.set(l.context, b * width);
        for (let i = 0; i < chunk; i++) input[b * width + ctxLen + i] = l.pcm[l.pos + i] / 32768;
        state.set(l.state[0], b * 128);           // state layout [2, B, 128]
        state.set(l.state[1], (B + b) * 128);
      });
      const out = await s.run({
        input: new ort.Tensor('float32', input, [B, width]),
        state: new ort.Tensor('float32', state, [2, B, 128]),
        sr,
      });
      chunks++;
      const probs = out[outName].data;
      const next = out[stateName].data;
      batch.forEach((l, b) => {
        l.state = [Float32Array.from(next.subarray(b * 128, b * 128 + 128)), Float32Array.from(next.subarray((B + b) * 128, (B + b) * 128 + 128))];
        l.context = input.slice(b * width + width - ctxLen, b * width + width);
        const p = probs[b];
        const pos = l.pos;
        l.pos += chunk;
        if (p >= THRESHOLD && l.tempEnd) l.tempEnd = 0;
        if (p >= THRESHOLD && !l.triggered) { l.triggered = true; l.start = pos; return; }
        if (p < NEG_THRESHOLD && l.triggered) {
          if (!l.tempEnd) l.tempEnd = pos;
          if (pos - l.tempEnd >= minSilence) {
            const end = l.tempEnd;
            l.tempEnd = 0;
            close(l, end);
          }
        }
      });
    }
  }
  return Object.assign(results, { chunks, ms: Date.now() - t0 });
}

/** One stream. */
async function speech(file, regions) {
  const r = await speechMany([{ file, regions }]);
  return { ...r[0], chunks: r.chunks, ms: r.ms };
}

/** Whether the model can be used here (loads it once). */
async function available() {
  try { await session(); return true; } catch { return false; }
}

module.exports = { speech, speechMany, available, MODEL, MODEL_SHA256 };
