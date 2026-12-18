'use strict';
/**
 * SRTP for the loggers' receive side, keyed by SDES (RFC 4568 a=crypto in the SDP), as SBCs and CUCM use for
 * SIPREC and Built-in-Bridge recording. RFC 3711 with the default AES counter mode and HMAC-SHA1 authentication,
 * plus the AES-256 suites of RFC 6188:
 *
 *   AES_CM_128_HMAC_SHA1_80   AES_CM_128_HMAC_SHA1_32   AES_256_CM_HMAC_SHA1_80   AES_256_CM_HMAC_SHA1_32
 *
 * Each side of an SDES exchange declares the key it sends with. A logger only receives, so it decrypts with the
 * key in the sender's SDP and answers with a key of its own that is never used (the answer must carry one).
 *
 * The rollover counter (ROC, how many times the 16-bit sequence number has wrapped) is not in the packet. A logger
 * that joins a call already in progress (a call moved here after its logger failed, more than about 22 minutes
 * into the call) does not know it: until the first packet authenticates, the next ROC values are tried as well.
 * Packets that fail authentication are dropped and counted, never written to the recording.
 */
const crypto = require('crypto');

const SUITES = {
  AES_CM_128_HMAC_SHA1_80: { keyLen: 16, saltLen: 14, tagLen: 10, aes: 'aes-128' },
  AES_CM_128_HMAC_SHA1_32: { keyLen: 16, saltLen: 14, tagLen: 4, aes: 'aes-128' },
  AES_256_CM_HMAC_SHA1_80: { keyLen: 32, saltLen: 14, tagLen: 10, aes: 'aes-256' },
  AES_256_CM_HMAC_SHA1_32: { keyLen: 32, saltLen: 14, tagLen: 4, aes: 'aes-256' },
};
const PREFERENCE = Object.keys(SUITES);
const ROC_SEARCH = 256;        // ROC values tried for a stream joined mid-call (256 wraps ≈ 93 hours of 20 ms packets)
const SEARCH_PACKETS = 50;     // packets the search is tried on before the stream is treated as undecryptable

/** AES counter mode keystream XORed onto data, with the 16-byte counter block iv. */
function aesCm(aes, key, iv, data) {
  const c = crypto.createCipheriv(`${aes}-ctr`, key, iv);
  return Buffer.concat([c.update(data), c.final()]);
}

/** RFC 3711 §4.3: session key for a label (0 encryption, 1 authentication, 2 salt), key derivation rate 0. */
function derive(suite, masterKey, masterSalt, label, len) {
  const iv = Buffer.alloc(16);
  masterSalt.copy(iv, 0, 0, 14);
  iv[7] ^= label; // key_id = label || index/kdr (0), 56 bits, right-aligned against the 112-bit salt
  return aesCm(suite.aes, masterKey, iv, Buffer.alloc(len));
}

/**
 * Parses one a=crypto attribute (sdp-transform's {id, suite, config}).
 * @returns {{tag:number, suite:string, key:Buffer, salt:Buffer, mkiLen:number, unencrypted:boolean, unauthenticated:boolean}|null}
 */
function parseCrypto(c) {
  const suite = SUITES[c && c.suite];
  if (!suite) return null;
  const [keyParams, ...session] = String(c.config || '').split(/\s+/);
  const first = keyParams.split(';')[0]; // several keys: the first is in use
  const m = /^inline:([A-Za-z0-9+/=]+)((?:\|[^|]*)*)$/.exec(first);
  if (!m) return null;
  const raw = Buffer.from(m[1], 'base64');
  if (raw.length !== suite.keyLen + suite.saltLen) return null;
  const mki = m[2].split('|').find((p) => p.includes(':'));
  return {
    tag: Number(c.id),
    suite: c.suite,
    key: raw.subarray(0, suite.keyLen),
    salt: raw.subarray(suite.keyLen),
    mkiLen: mki ? Number(mki.split(':')[1]) || 0 : 0,
    unencrypted: session.includes('UNENCRYPTED_SRTP'),
    unauthenticated: session.includes('UNAUTHENTICATED_SRTP'),
  };
}

/** Whether an SDP media line asks for SRTP (RTP/SAVP, RTP/SAVPF). DTLS-SRTP (UDP/TLS/RTP/SAVP) is not supported. */
const isSecure = (m) => /SAVP/i.test((m && m.protocol) || '');
const isDtls = (m) => /TLS/i.test((m && m.protocol) || '');

/** The sender's crypto attribute this logger will use, in our order of preference, or null. */
function choose(m) {
  const offers = ((m && m.crypto) || []).map(parseCrypto).filter(Boolean);
  for (const s of PREFERENCE) { const c = offers.find((x) => x.suite === s); if (c) return c; }
  return null;
}

/** Our answer's a=crypto line: same tag and suite as the sender's, with a fresh key of ours (never used to send). */
function answerLine(c) {
  const s = SUITES[c.suite];
  return `a=crypto:${c.tag} ${c.suite} inline:${crypto.randomBytes(s.keyLen + s.saltLen).toString('base64')}`;
}

/** Crypto lines for an offer this logger makes (CUCM delayed offer) when SRTP is required. */
function offerLines() {
  return ['AES_CM_128_HMAC_SHA1_80', 'AES_CM_128_HMAC_SHA1_32'].map((s, i) => answerLine({ tag: i + 1, suite: s }));
}

/** Receive context for one stream. unprotect() turns an SRTP packet into the RTP packet, or null (reason in lastError). */
class SrtpReceiver {
  constructor(c) {
    this.c = c;
    this.suite = SUITES[c.suite];
    this.ke = derive(this.suite, c.key, c.salt, 0, this.suite.keyLen);
    this.ka = derive(this.suite, c.key, c.salt, 1, 20);
    this.ks = derive(this.suite, c.key, c.salt, 2, 14);
    this.ssrcs = new Map(); // SSRC -> { roc, sl, locked, tries }
    this.lastError = null;  // why the last packet was refused: rtcp, short, auth
    this.rocFound = null;   // the ROC the stream was found at, when it joined mid-call
  }

  /** RFC 3711 §3.3.1: the most likely ROC for this sequence number. */
  static guess(st, seq) {
    if (st.sl < 32768) return seq - st.sl > 32768 ? (st.roc - 1) >>> 0 : st.roc;
    return st.sl - 32768 > seq ? (st.roc + 1) >>> 0 : st.roc;
  }

  auth(packet, authLen, roc) {
    const h = crypto.createHmac('sha1', this.ka);
    h.update(packet.subarray(0, authLen));
    const r = Buffer.alloc(4);
    r.writeUInt32BE(roc >>> 0, 0);
    h.update(r);
    const tag = packet.subarray(packet.length - this.suite.tagLen);
    return crypto.timingSafeEqual(h.digest().subarray(0, this.suite.tagLen), tag);
  }

  unprotect(packet) {
    this.lastError = 'short';
    if (packet.length < 12 || (packet[0] >> 6) !== 2) return null;
    const pt = packet[1] & 0x7f;
    if (pt >= 72 && pt <= 76) { this.lastError = 'rtcp'; return null; } // SRTCP with rtcp-mux: no audio in it
    const cc = packet[0] & 0x0f;
    let hl = 12 + cc * 4;
    if (packet[0] & 0x10) { if (packet.length < hl + 4) return null; hl += 4 + packet.readUInt16BE(hl + 2) * 4; }
    const trailer = (this.c.unauthenticated ? 0 : this.suite.tagLen) + this.c.mkiLen;
    if (packet.length < hl + trailer) return null;
    const authLen = packet.length - trailer; // header and encrypted payload (MKI and tag follow)
    const seq = packet.readUInt16BE(2);
    const ssrc = packet.readUInt32BE(8);
    let st = this.ssrcs.get(ssrc);
    if (!st) { st = { roc: 0, sl: seq, locked: false, tries: 0 }; this.ssrcs.set(ssrc, st); }

    let roc = st.locked ? SrtpReceiver.guess(st, seq) : st.roc;
    if (!this.c.unauthenticated) {
      let ok = this.auth(packet, authLen, roc);
      if (!ok && !st.locked && st.tries < SEARCH_PACKETS) {
        // joined mid-call: the sender's ROC may be past 0
        st.tries++;
        for (let r = 1; r < ROC_SEARCH && !ok; r++) if (this.auth(packet, authLen, r)) { roc = r; ok = true; }
      }
      if (!ok) { this.lastError = 'auth'; return null; }
    }
    // a packet authenticated (or authentication is off): the ROC is known from here on
    if (!st.locked) { st.locked = true; st.roc = roc; st.sl = seq; if (roc) this.rocFound = roc; }
    else if (roc === st.roc && seq > st.sl) st.sl = seq;
    else if (roc === ((st.roc + 1) >>> 0)) { st.roc = roc; st.sl = seq; }

    const out = Buffer.from(packet.subarray(0, authLen));
    if (!this.c.unencrypted) {
      // IV = (k_s · 2^16) XOR (SSRC · 2^64) XOR (index · 2^16), index = ROC · 2^16 + SEQ
      const iv = Buffer.alloc(16);
      this.ks.copy(iv, 0, 0, 14);
      iv[4] ^= (ssrc >>> 24) & 0xff; iv[5] ^= (ssrc >>> 16) & 0xff; iv[6] ^= (ssrc >>> 8) & 0xff; iv[7] ^= ssrc & 0xff;
      iv[8] ^= (roc >>> 24) & 0xff; iv[9] ^= (roc >>> 16) & 0xff; iv[10] ^= (roc >>> 8) & 0xff; iv[11] ^= roc & 0xff;
      iv[12] ^= (seq >>> 8) & 0xff; iv[13] ^= seq & 0xff;
      aesCm(this.suite.aes, this.ke, iv, out.subarray(hl)).copy(out, hl);
    }
    this.lastError = null;
    return out;
  }
}

/** The sending side, for tests and simulators: protect() turns an RTP packet into SRTP with the given ROC. */
class SrtpSender {
  constructor(c) {
    this.c = c;
    this.suite = SUITES[c.suite];
    this.ke = derive(this.suite, c.key, c.salt, 0, this.suite.keyLen);
    this.ka = derive(this.suite, c.key, c.salt, 1, 20);
    this.ks = derive(this.suite, c.key, c.salt, 2, 14);
  }

  protect(rtp, roc = 0) {
    const cc = rtp[0] & 0x0f;
    let hl = 12 + cc * 4;
    if (rtp[0] & 0x10) hl += 4 + rtp.readUInt16BE(hl + 2) * 4;
    const seq = rtp.readUInt16BE(2);
    const ssrc = rtp.readUInt32BE(8);
    const iv = Buffer.alloc(16);
    this.ks.copy(iv, 0, 0, 14);
    iv[4] ^= (ssrc >>> 24) & 0xff; iv[5] ^= (ssrc >>> 16) & 0xff; iv[6] ^= (ssrc >>> 8) & 0xff; iv[7] ^= ssrc & 0xff;
    iv[8] ^= (roc >>> 24) & 0xff; iv[9] ^= (roc >>> 16) & 0xff; iv[10] ^= (roc >>> 8) & 0xff; iv[11] ^= roc & 0xff;
    iv[12] ^= (seq >>> 8) & 0xff; iv[13] ^= seq & 0xff;
    const enc = Buffer.concat([rtp.subarray(0, hl), aesCm(this.suite.aes, this.ke, iv, rtp.subarray(hl))]);
    const h = crypto.createHmac('sha1', this.ka);
    const r = Buffer.alloc(4);
    r.writeUInt32BE(roc >>> 0, 0);
    h.update(enc); h.update(r);
    return Buffer.concat([enc, h.digest().subarray(0, this.suite.tagLen)]);
  }
}

module.exports = { SUITES, parseCrypto, choose, answerLine, offerLines, isSecure, isDtls, derive, SrtpReceiver, SrtpSender };
