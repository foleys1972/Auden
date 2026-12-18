'use strict';
/**
 * HTTP for platform APIs: JSON calls with retry (429 Retry-After, 5xx, network errors), paged downloads to
 * disk, and OAuth client-credentials tokens cached until shortly before they expire.
 */
const fs = require('fs');
const { pipeline } = require('stream/promises');
const { Readable } = require('stream');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class HttpError extends Error {
  constructor(status, message, body) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

/**
 * @param {string} url
 * @param {{method?:string, headers?:object, json?:any, form?:object, timeoutMs?:number, retries?:number, accept?:number[]}} [o]
 * @returns {Promise<{status:number, data:any, headers:Headers}>}
 */
async function request(url, o = {}) {
  const retries = o.retries ?? 4;
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      const headers = { Accept: 'application/json', ...(o.headers || {}) };
      let body;
      if (o.json !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(o.json); }
      if (o.form) { headers['Content-Type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(o.form).toString(); }
      res = await fetch(url, { method: o.method || 'GET', headers, body, signal: AbortSignal.timeout(o.timeoutMs || 60000) });
    } catch (err) {
      if (attempt >= retries) throw new Error(`${o.method || 'GET'} ${redact(url)}: ${err.message}`);
      await sleep(Math.min(30000, 1000 * 2 ** attempt));
      continue;
    }
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    if (res.ok || (o.accept || []).includes(res.status)) return { status: res.status, data, headers: res.headers };
    const retryable = res.status === 429 || res.status >= 500;
    if (retryable && attempt < retries) {
      const ra = Number(res.headers.get('retry-after'));
      await sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 120000) : Math.min(30000, 1000 * 2 ** attempt));
      continue;
    }
    const msg = data && typeof data === 'object' ? (data.message || data.error_description || (data.error && (data.error.message || data.error)) || JSON.stringify(data).slice(0, 200)) : String(text).slice(0, 200);
    throw new HttpError(res.status, `${o.method || 'GET'} ${redact(url)} → ${res.status} ${msg}`, data);
  }
}

/** Streams a download to a file. Returns its size. */
async function download(url, dest, { headers = {}, timeoutMs = 30 * 60000, retries = 3, maxBytes = 0 } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new HttpError(res.status, `download ${redact(url)} → ${res.status}`);
      const len = Number(res.headers.get('content-length'));
      if (maxBytes && len > maxBytes) throw new HttpError(413, `download ${redact(url)} is ${len} bytes, over the ${maxBytes}-byte limit`);
      const tmp = `${dest}.part`;
      await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmp));
      fs.renameSync(tmp, dest);
      return fs.statSync(dest).size;
    } catch (err) {
      if (attempt >= retries || (err.status && err.status < 500 && err.status !== 429)) throw err;
      await sleep(Math.min(30000, 2000 * 2 ** attempt));
    }
  }
}

/** Hides tokens that some platforms put in query strings. */
function redact(url) {
  return String(url).replace(/(access_token|token|sig|signature|X-Amz-Signature|X-Amz-Credential)=[^&]+/gi, '$1=…');
}

/** OAuth token cache: fetcher() returns {access_token, expires_in}. */
class TokenCache {
  constructor(fetcher) {
    this.fetcher = fetcher;
    this.token = null;
    this.expires = 0;
  }

  async get() {
    if (this.token && Date.now() < this.expires) return this.token;
    const t = await this.fetcher();
    if (!t || !t.access_token) throw new Error('token endpoint returned no access_token');
    this.token = t.access_token;
    this.expires = Date.now() + Math.max(60, (Number(t.expires_in) || 3600) - 120) * 1000;
    return this.token;
  }

  reset() { this.token = null; this.expires = 0; }
}

const basic = (id, secret) => `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`;

module.exports = { request, download, TokenCache, HttpError, basic, redact, sleep };
