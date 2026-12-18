'use strict';

const { Buffer } = require('buffer');

function asUtf8String(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (Buffer.isBuffer(v)) return v.toString('utf8');
  return '';
}

/**
 * Recursively collect strings that look like PCAP paths from rtpengine NG (bencode → JS).
 * rtpengine-client decodes with utf8, but list/dict values may still be Buffer in some builds.
 */
function extractPcapPathsFromResponse(obj, seen = new Set()) {
  const out = [];
  if (obj == null) return out;
  if (typeof obj !== 'object' && !Buffer.isBuffer(obj)) return out;

  if (typeof obj === 'object' && !Array.isArray(obj) && !(obj instanceof Date)) {
    if (seen.has(obj)) return out;
    seen.add(obj);
  }

  if (Array.isArray(obj)) {
    for (const item of obj) {
      const s = asUtf8String(item);
      if (s && /\.pcap(ng)?$/i.test(s)) out.push(s);
      else if (item && typeof item === 'object') out.push(...extractPcapPathsFromResponse(item, seen));
    }
    return [...new Set(out)];
  }

  if (Buffer.isBuffer(obj)) {
    const s = asUtf8String(obj);
    if (s && /\.pcap(ng)?$/i.test(s)) out.push(s);
    return [...new Set(out)];
  }

  for (const [k, v] of Object.entries(obj)) {
    const kl = String(k).toLowerCase();
    if (typeof v === 'string' || Buffer.isBuffer(v)) {
      const s = asUtf8String(v);
      if (s && /\.pcap(ng)?$/i.test(s)) out.push(s);
      else if (
        s &&
        (kl.includes('recording') && (kl.includes('file') || kl.includes('path'))) &&
        /[\\/]/.test(s)
      ) {
        out.push(s);
      }
    } else if (v && typeof v === 'object') {
      out.push(...extractPcapPathsFromResponse(v, seen));
    }
  }
  return [...new Set(out)];
}

module.exports = { extractPcapPathsFromResponse, asUtf8String };
