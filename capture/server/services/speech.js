'use strict';
/**
 * Speech detection on a recorded stream (16-bit PCM WAV), for the call quality assessment.
 *
 * An energy voice-activity detector with an adaptive threshold:
 *   - 20 ms frames, level in dBFS
 *   - noise floor = 10th percentile of the frame levels (digital silence, e.g. padding for gaps, is ignored)
 *   - a frame is active when it is louder than the noise floor + 10 dB (kept between -50 and -30 dBFS); short gaps are bridged
 *     (200 ms hangover) and blips under 100 ms dropped
 *   - steady sounds are not speech: an active stretch whose level hardly varies (a dial tone, a test tone,
 *     music on hold with a constant level) is counted as tone, because speech rises and falls with syllables
 * It also reports level and clipping, so a side that was recorded too quiet or distorted can be spotted.
 */
const fs = require('fs');
const wav = require('./wav');

const FRAME_MS = 20;
const HANGOVER_FRAMES = 10;  // 200 ms
const MIN_SEGMENT_FRAMES = 5; // 100 ms
const TONE_STDDEV_DB = 1.5;   // a stretch whose level varies less than this is a steady tone
const CLIP = 32000;

/** @returns {{durationMs:number, speechMs:number, toneMs:number, speechPct:number, segments:number, speechLevelDb:number|null, peakDb:number, noiseFloorDb:number|null, clippingPct:number}} */
function analyse(file) {
  const info = wav.info(file);
  if (info.bits !== 16) throw new Error(`speech detection needs 16-bit PCM, ${file} is ${info.bits}-bit`);
  const ch = info.channels;
  const frameSamples = Math.max(1, Math.round((info.sampleRate * FRAME_MS) / 1000));
  const frameBytes = frameSamples * 2 * ch;
  const totalFrames = Math.floor(info.dataBytes / frameBytes);
  const db = new Float32Array(totalFrames);
  const clipped = new Uint32Array(totalFrames);
  let peak = 0;
  const fd = fs.openSync(file, 'r');
  try {
    const chunkFrames = 500; // 10 s per read
    const buf = Buffer.alloc(chunkFrames * frameBytes);
    for (let f0 = 0; f0 < totalFrames; f0 += chunkFrames) {
      const nFrames = Math.min(chunkFrames, totalFrames - f0);
      fs.readSync(fd, buf, 0, nFrames * frameBytes, info.dataOffset + f0 * frameBytes);
      for (let k = 0; k < nFrames; k++) {
        let sum = 0;
        let clip = 0;
        const base = k * frameBytes;
        for (let i = 0; i < frameSamples * ch; i++) {
          const s = buf.readInt16LE(base + i * 2);
          sum += s * s;
          const a = s < 0 ? -s : s;
          if (a >= CLIP) clip++;
          if (a > peak) peak = a;
        }
        const rms = Math.sqrt(sum / (frameSamples * ch));
        db[f0 + k] = rms < 1 ? -120 : 20 * Math.log10(rms / 32768);
        clipped[f0 + k] = clip;
      }
    }
  } finally {
    fs.closeSync(fd);
  }

  const real = Array.from(db).filter((x) => x > -100).sort((a, b) => a - b);
  const noise = real.length ? real[Math.floor(real.length * 0.1)] : null;
  // capped at -30 dBFS: when a whole stream is one steady sound, the floor would otherwise rise to that sound
  const threshold = Math.min(-30, Math.max(-50, (noise ?? -100) + 10));

  // active frames with hangover, then segments
  const active = new Uint8Array(totalFrames);
  let hang = 0;
  for (let i = 0; i < totalFrames; i++) {
    if (db[i] > threshold) { active[i] = 1; hang = HANGOVER_FRAMES; } else if (hang > 0) { active[i] = 1; hang--; }
  }
  let speechFrames = 0;
  let toneFrames = 0;
  let segments = 0;
  let levelSum = 0;
  let levelN = 0;
  let clipSamples = 0;
  const regions = []; // [startMs, endMs] of every stretch with sound (speech or tone), for Silero
  const timeline = []; // [startMs, endMs] of speech (energy method)
  for (let i = 0; i < totalFrames;) {
    if (!active[i]) { i++; continue; }
    let j = i;
    while (j < totalFrames && active[j]) j++;
    const len = j - i;
    if (len >= MIN_SEGMENT_FRAMES) {
      regions.push([i * FRAME_MS, j * FRAME_MS]);
      // level variation over the frames that are really above the threshold
      const loud = [];
      for (let k = i; k < j; k++) if (db[k] > threshold) loud.push(db[k]);
      const mean = loud.reduce((a, b) => a + b, 0) / Math.max(1, loud.length);
      const sd = Math.sqrt(loud.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, loud.length));
      if (loud.length >= MIN_SEGMENT_FRAMES && sd < TONE_STDDEV_DB) {
        toneFrames += len;
      } else {
        speechFrames += len;
        segments++;
        timeline.push([i * FRAME_MS, j * FRAME_MS]);
        for (const x of loud) { levelSum += x; levelN++; }
        for (let k = i; k < j; k++) clipSamples += clipped[k];
      }
    }
    i = j;
  }
  const durationMs = totalFrames * FRAME_MS;
  const speechMs = speechFrames * FRAME_MS;
  return {
    durationMs,
    speechMs,
    toneMs: toneFrames * FRAME_MS,
    speechPct: durationMs ? Math.round((speechMs / durationMs) * 1000) / 10 : 0,
    segments,
    speechLevelDb: levelN ? Math.round((levelSum / levelN) * 10) / 10 : null,
    peakDb: peak ? Math.round(20 * Math.log10(peak / 32768) * 10) / 10 : -120,
    noiseFloorDb: noise == null ? null : Math.round(noise * 10) / 10,
    clippingPct: speechFrames ? Math.round((clipSamples / (speechFrames * frameSamples * ch)) * 10000) / 100 : 0,
    regions,
    timeline,
  };
}

/**
 * Conversation figures from the sides' speech timelines (as Verba reports them):
 *   silencePct         share of the call with nobody speaking
 *   crosstalkPct       share of the call with two or more sides speaking at once
 *   longestSilenceSec  the longest stretch with nobody speaking
 */
function conversation(timelines, durationMs) {
  if (!durationMs) return { silencePct: null, crosstalkPct: null, longestSilenceSec: null };
  const ev = [];
  for (const t of timelines) for (const [a, b] of t) { ev.push([a, 1]); ev.push([b, -1]); }
  ev.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  let active = 0;
  let last = 0;
  let speech = 0;
  let cross = 0;
  let longest = 0;
  let quietFrom = 0;
  for (const [at, d] of ev) {
    const t = Math.min(at, durationMs);
    if (active >= 1) speech += t - last;
    if (active >= 2) cross += t - last;
    if (active === 0 && d > 0) longest = Math.max(longest, t - quietFrom);
    active += d;
    if (active === 0) quietFrom = t;
    last = t;
  }
  longest = Math.max(longest, durationMs - quietFrom);
  const pct = (x) => Math.round((x / durationMs) * 1000) / 10;
  return { silencePct: pct(durationMs - speech), crosstalkPct: pct(cross), longestSilenceSec: Math.round(longest / 100) / 10 };
}

/**
 * The call's speech assessment from its streams' results.
 * speech     speech on every side
 * one_way    speech on some sides only (two or more streams)
 * no_speech  no speech on any side (silence, or only tones)
 * @param {Array<{label:string, role:string, result:ReturnType<typeof analyse>}>} streams
 * @param {{speechMinSec:number}} t
 */
function assessCall(streams, t) {
  const min = (t.speechMinSec || 1) * 1000;
  const sides = streams.map((s) => ({
    label: s.label, role: s.role, speech: s.result.speechMs >= min, ...s.result,
    levelWarning: s.result.clippingPct >= 1 ? 'clipping' : s.result.speechLevelDb !== null && s.result.speechLevelDb < -40 ? 'very quiet' : null,
  }));
  const withSpeech = sides.filter((s) => s.speech).length;
  const flag = withSpeech === 0 ? 'no_speech' : withSpeech < sides.length ? 'one_way' : 'speech';
  return { flag, streams: sides };
}

/**
 * The speech check for a call, as post-processing runs it: levels, clipping and tones from the energy analysis;
 * speech from Silero (Settings → Archiving & speech → speech engine), or from the energy analysis if Silero is
 * off or can't run here. The result says which engine decided.
 * @param {Array<{label:string, role:string, path:string}>} streams  16-bit mono WAVs
 * @param {{speechEngine?:string, speechMinSec:number}} m
 */
async function assessStreams(streams, m) {
  const results = streams.map((s) => ({ label: s.label, role: s.role, path: s.path, result: analyse(s.path) }));
  let engine = 'energy';
  let note = null;
  if ((m.speechEngine || 'silero') === 'silero') {
    try {
      const sil = await require('./silero').speechMany(results.map((r) => ({ file: r.path, regions: r.result.regions })));
      results.forEach((r, i) => {
        r.result.energySpeechMs = r.result.speechMs;
        r.result.speechMs = sil[i].speechMs;
        r.result.segments = sil[i].segments;
        r.result.timeline = sil[i].timeline;
        r.result.speechPct = r.result.durationMs ? Math.round((sil[i].speechMs / r.result.durationMs) * 1000) / 10 : 0;
      });
      engine = 'silero';
    } catch (err) {
      note = `Silero could not run, energy detection used instead: ${err.message}`;
    }
  }
  const callMs = Math.max(0, ...results.map((r) => r.result.durationMs));
  const conv = conversation(results.map((r) => r.result.timeline || []), callMs);
  for (const r of results) { delete r.result.regions; delete r.result.timeline; } // not stored
  const out = assessCall(results, m);
  out.conversation = conv;
  out.engine = engine;
  if (note) out.note = note;
  return out;
}

const LABEL = { speech: 'Speech on both sides', one_way: 'Speech on one side only', no_speech: 'No speech detected' };

/** Why a speech flag is not "speech on both sides". Null when there is nothing to add. */
function explain(speech) {
  const flag = speech && typeof speech === 'object' ? speech.flag : speech;
  if (flag === 'one_way') {
    const quiet = speech && Array.isArray(speech.streams)
      ? speech.streams.filter((s) => s && !s.speech).map((s) => (s.role === 'local' ? 'the recorded party' : s.role === 'remote' ? 'the other party' : `stream ${s.label}`))
      : [];
    const who = quiet.length ? `${quiet.join(' and ')} had no speech. ` : '';
    return `Speech was detected on only one side. ${who}The quiet side may have been silent, or its audio did not reach the logger.`;
  }
  if (flag === 'no_speech') return 'No speech was detected. The recording may be silence, a tone, or too quiet for the detector.';
  return null;
}

module.exports = { analyse, assessCall, assessStreams, conversation, explain, LABEL };
