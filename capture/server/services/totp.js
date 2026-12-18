'use strict';
/**
 * Two-step sign-in codes: time-based one-time passwords (RFC 6238: HMAC-SHA1, 6 digits, 30-second steps), as every
 * authenticator app produces them, and one-time recovery codes for a lost phone.
 */
const crypto = require('crypto');

const STEP_SEC = 30;
const DIGITS = 6;
const WINDOW = 1; // a code from the step before or after is accepted (clocks differ, people type slowly)
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32(buf) {
  let bits = '';
  for (const b of buf) bits += b.toString(2).padStart(8, '0');
  let out = '';
  for (let i = 0; i < bits.length; i += 5) out += ALPHABET[parseInt(bits.slice(i, i + 5).padEnd(5, '0'), 2)];
  return out;
}
function fromBase32(s) {
  let bits = '';
  for (const ch of String(s).toUpperCase().replace(/[^A-Z2-7]/g, '')) bits += ALPHABET.indexOf(ch).toString(2).padStart(5, '0');
  const out = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(out);
}

/** A new key, base32 (160 bits, the size the RFC recommends). */
const newSecret = () => base32(crypto.randomBytes(20));
const stepAt = (ms = Date.now()) => Math.floor(ms / 1000 / STEP_SEC);

/** The code for a step. */
function codeAt(secret, step) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac('sha1', fromBase32(secret)).update(counter).digest();
  const o = h[h.length - 1] & 0x0f;
  const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 10 ** DIGITS).padStart(DIGITS, '0');
}

/**
 * @param {number} lastStep  the step of the last code accepted for this user: that one and older are refused
 * @returns {number|null} the step the code belongs to, or null when it is wrong, too old or already used
 */
function verify(secret, code, lastStep = 0, now = Date.now()) {
  const given = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(given)) return null;
  const at = stepAt(now);
  let found = null;
  for (let s = at - WINDOW; s <= at + WINDOW; s++) {
    // every candidate is compared, in constant time, so timing says nothing about which step matched
    const same = crypto.timingSafeEqual(Buffer.from(codeAt(secret, s)), Buffer.from(given));
    if (same && s > lastStep && found === null) found = s;
  }
  return found;
}

/** What an authenticator app reads (as a QR code or a link): otpauth://totp/Issuer:account?secret=…&issuer=… */
function uri(issuer, account, secret) {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${DIGITS}&period=${STEP_SEC}`;
}

const normalizeRecovery = (c) => String(c || '').toLowerCase().replace(/[^a-z2-7]/g, '');
const hashRecovery = (c) => crypto.createHash('sha256').update(normalizeRecovery(c)).digest('hex');
/** Eight one-time codes (50 bits each), shown once: xxxxx-xxxxx. Only their hashes are stored. */
function newRecoveryCodes(n = 8) {
  const codes = Array.from({ length: n }, () => { const c = base32(crypto.randomBytes(7)).slice(0, 10).toLowerCase(); return `${c.slice(0, 5)}-${c.slice(5)}`; });
  return { codes, hashes: codes.map(hashRecovery) };
}
/** @returns {string[]|null} the hashes left once this code is used, or null when it is not one of them */
function useRecovery(hashes, code) {
  if (normalizeRecovery(code).length !== 10) return null;
  const h = hashRecovery(code);
  const list = Array.isArray(hashes) ? hashes : [];
  return list.includes(h) ? list.filter((x) => x !== h) : null;
}

module.exports = { newSecret, codeAt, stepAt, verify, uri, newRecoveryCodes, useRecovery, base32, fromBase32, STEP_SEC };
