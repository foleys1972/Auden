'use strict';
/**
 * G.711 A-law / µ-law codec (ITU-T G.711, after the public-domain Sun g711.c).
 * Table-driven: decode = 256-entry Int16 table, encode = 65536-entry Uint8 table.
 */

const A_SEG_END = [0x1F, 0x3F, 0x7F, 0xFF, 0x1FF, 0x3FF, 0x7FF, 0xFFF];
const U_SEG_END = [0x3F, 0x7F, 0xFF, 0x1FF, 0x3FF, 0x7FF, 0xFFF, 0x1FFF];
const U_BIAS = 0x84;
const U_CLIP = 8159;

function seg(val, table) {
  for (let i = 0; i < table.length; i++) if (val <= table[i]) return i;
  return table.length;
}

function linearToAlaw(pcm) {
  let p = pcm >> 3;
  let mask;
  if (p >= 0) mask = 0xD5;
  else { mask = 0x55; p = -p - 1; }
  const s = seg(p, A_SEG_END);
  if (s >= 8) return 0x7F ^ mask;
  let aval = s << 4;
  aval |= s < 2 ? (p >> 1) & 0x0F : (p >> s) & 0x0F;
  return aval ^ mask;
}

function alawToLinear(a) {
  a ^= 0x55;
  let t = (a & 0x0F) << 4;
  const s = (a & 0x70) >> 4;
  if (s === 0) t += 8;
  else if (s === 1) t += 0x108;
  else { t += 0x108; t <<= s - 1; }
  return (a & 0x80) ? t : -t;
}

function linearToUlaw(pcm) {
  let p = pcm >> 2;
  let mask;
  if (p < 0) { p = -p; mask = 0x7F; } else mask = 0xFF;
  if (p > U_CLIP) p = U_CLIP;
  p += U_BIAS >> 2;
  const s = seg(p, U_SEG_END);
  if (s >= 8) return 0x7F ^ mask;
  return ((s << 4) | ((p >> (s + 1)) & 0x0F)) ^ mask;
}

function ulawToLinear(u) {
  u = ~u & 0xFF;
  let t = ((u & 0x0F) << 3) + U_BIAS;
  t <<= (u & 0x70) >> 4;
  return (u & 0x80) ? (U_BIAS - t) : (t - U_BIAS);
}

const DEC = { pcma: new Int16Array(256), pcmu: new Int16Array(256) };
const ENC = { pcma: new Uint8Array(65536), pcmu: new Uint8Array(65536) };
for (let i = 0; i < 256; i++) {
  DEC.pcma[i] = alawToLinear(i);
  DEC.pcmu[i] = ulawToLinear(i);
}
for (let i = 0; i < 65536; i++) {
  const s = i - 32768;
  ENC.pcma[i] = linearToAlaw(s);
  ENC.pcmu[i] = linearToUlaw(s);
}

/** RTP static payload types */
const PAYLOAD_TYPE = { pcmu: 0, pcma: 8, opus: 111 }; // opus: packets from opus-packets.js
const CODEC_BY_PT = { 0: 'pcmu', 8: 'pcma' };
const RTPMAP = { pcmu: 'PCMU/8000', pcma: 'PCMA/8000', opus: 'opus/48000/2' };
/** encoded byte for digital silence */
const SILENCE = { pcma: 0xD5, pcmu: 0xFF };

/** @param {Int16Array} pcm @param {'pcma'|'pcmu'} codec @returns {Buffer} */
function encode(pcm, codec) {
  const table = ENC[codec];
  const out = Buffer.allocUnsafe(pcm.length);
  for (let i = 0; i < pcm.length; i++) out[i] = table[pcm[i] + 32768];
  return out;
}

/** @param {Uint8Array} bytes @param {'pcma'|'pcmu'} codec @returns {Int16Array} */
function decode(bytes, codec) {
  const table = DEC[codec];
  const out = new Int16Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) out[i] = table[bytes[i]];
  return out;
}

module.exports = { encode, decode, PAYLOAD_TYPE, CODEC_BY_PT, RTPMAP, SILENCE };
