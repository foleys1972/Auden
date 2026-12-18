'use strict';
/**
 * Opus packets for the simulator: a tone encoded once with ffmpeg (libopus, 20 ms frames), taken out of its Ogg
 * pages and sent round and round. Load tests need real Opus on the wire, not an Opus encoder per stream.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

let cached = null;

function ffmpeg() {
  const root = path.join(__dirname, '..', '..');
  return [process.env.SIPREC_FFMPEG, path.join(root, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')].find((c) => c && fs.existsSync(c)) || 'ffmpeg';
}

/** Packets of an Ogg Opus file (the two header packets left out). */
function oggPackets(buf) {
  const packets = [];
  let cur = [];
  let o = 0;
  while (o + 27 <= buf.length && buf.toString('ascii', o, o + 4) === 'OggS') {
    const n = buf[o + 26];
    const lacing = buf.subarray(o + 27, o + 27 + n);
    let p = o + 27 + n;
    for (const len of lacing) {
      cur.push(buf.subarray(p, p + len));
      p += len;
      if (len < 255) { packets.push(Buffer.concat(cur)); cur = []; }
    }
    o = p;
  }
  return packets.slice(2); // OpusHead, OpusTags
}

/** @param {number} [hz] tone frequency @returns {Buffer[]} one 20 ms packet each */
function opusPackets(hz = 440) {
  if (cached && cached.hz === hz) return cached.packets;
  const out = path.join(os.tmpdir(), `siprec-sim-opus-${hz}-${process.pid}.ogg`);
  const r = spawnSync(ffmpeg(), ['-nostdin', '-y', '-loglevel', 'error', '-f', 'lavfi', '-i', `sine=frequency=${hz}:sample_rate=48000:duration=10`,
    '-ac', '1', '-c:a', 'libopus', '-b:a', '24k', '-frame_duration', '20', '-application', 'voip', out]);
  if (r.status !== 0) throw new Error(`ffmpeg could not make Opus packets: ${String(r.stderr).trim()}`);
  const packets = oggPackets(fs.readFileSync(out));
  fs.rmSync(out, { force: true });
  if (!packets.length) throw new Error('no Opus packets');
  cached = { hz, packets };
  return packets;
}

module.exports = { opusPackets, oggPackets };
