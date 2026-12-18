'use strict';
/**
 * Encrypts integration secrets at rest (AES-256-GCM). The key lives in data/console-secrets.key
 * (or CONSOLE_SECRETS_KEY, 64 hex chars). Back the key up with the database: without it,
 * stored integration passwords and tokens cannot be decrypted and must be re-entered.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const paths = require('../paths');

let key = null;
function getKey() {
  if (key) return key;
  if (process.env.CONSOLE_SECRETS_KEY) {
    key = Buffer.from(process.env.CONSOLE_SECRETS_KEY, 'hex');
  } else {
    const file = path.join(paths.dataDir(), 'console-secrets.key');
    if (!fs.existsSync(file)) fs.writeFileSync(file, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
    key = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'hex');
  }
  if (key.length !== 32) throw new Error('secrets key must be 32 bytes (64 hex characters)');
  return key;
}

/** @param {object} obj @returns {string} v1.<iv>.<tag>.<ciphertext> (base64) */
function seal(obj) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', getKey(), iv);
  const data = Buffer.concat([c.update(JSON.stringify(obj || {}), 'utf8'), c.final()]);
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), data.toString('base64')].join('.');
}

/** @returns {object} decrypted secrets, or {} if none */
function open(blob) {
  if (!blob) return {};
  const [v, iv, tag, data] = blob.split('.');
  if (v !== 'v1') throw new Error('unknown secrets format');
  const d = crypto.createDecipheriv('aes-256-gcm', getKey(), Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return JSON.parse(Buffer.concat([d.update(Buffer.from(data, 'base64')), d.final()]).toString('utf8'));
}

/** Which secret fields are set — the only thing ever sent to the browser. */
function setFlags(blob) {
  try { return Object.fromEntries(Object.keys(open(blob)).map((k) => [k, true])); } catch { return {}; }
}

module.exports = { seal, open, setFlags };
