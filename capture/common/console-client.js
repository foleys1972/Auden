'use strict';
/** Talks to the console's ingest API with this recorder's bearer token. */
const fs = require('fs');
const os = require('os');
const { Readable } = require('stream');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const crypto = require('crypto');

class ConsoleClient {
  constructor({ consoleUrl, token }) {
    this.base = consoleUrl.replace(/\/+$/, '');
    this.auth = { Authorization: `Bearer ${token}` };
  }

  /** Sends this node's captured log entries (common/logging.js) with every heartbeat. */
  attachEvents(buffer) { this.events = buffer; }

  async request(method, url, { json, body, headers = {}, timeoutMs = 120000 } = {}) {
    const res = await fetch(this.base + url, {
      method,
      headers: { ...this.auth, ...headers, ...(json !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: json !== undefined ? JSON.stringify(json) : body,
      duplex: body ? 'half' : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = { error: text }; }
    if (!res.ok) throw new Error(`${method} ${url} → ${res.status} ${(data && data.error) || res.statusText}`);
    return data;
  }

  config(options = {}) { return this.request('GET', '/api/ingest/config', options); }

  /** Every heartbeat names the host, so the console can see when routers and loggers share a machine. */
  async heartbeat(status) {
    const events = this.events ? this.events.take(500) : [];
    const eventsDropped = this.events ? this.events.takeDropped() : 0;
    try {
      // a short timeout: a heartbeat stuck for minutes would make the console think the node is offline
      const r = await this.request('POST', '/api/ingest/heartbeat', {
        json: { hostname: os.hostname(), ...status, events, eventsDropped }, timeoutMs: 15000,
      });
      if (this.events && r && r.captureLevel) this.events.setLevel(r.captureLevel);
      return r;
    } catch (err) {
      if (this.events) { this.events.putBack(events); this.events.dropped += eventsDropped; }
      throw err;
    }
  }

  placement() { return this.request('GET', '/api/ingest/placement', { timeoutMs: 15000 }); }

  /** Routers: the SIP Call-IDs a logger was recording at its last heartbeat. */
  liveCalls(loggerId) { return this.request('GET', `/api/ingest/live-calls/${encodeURIComponent(loggerId)}`, { timeoutMs: 10000 }); }

  putFile(key, name, filePath, sha256) {
    return this.request('PUT', `/api/ingest/sessions/${encodeURIComponent(key)}/files/${encodeURIComponent(name)}`, {
      body: Readable.toWeb(fs.createReadStream(filePath)),
      headers: { 'Content-Type': 'application/octet-stream', 'X-Sha256': sha256, 'Content-Length': String(fs.statSync(filePath).size) },
    });
  }

  postSession(key, session) {
    return this.request('POST', `/api/ingest/sessions/${encodeURIComponent(key)}`, { json: session });
  }

  // ---- transcription servers
  transcriptJobs(limit, reclaim) {
    const q = `limit=${Math.max(1, Number(limit) || 1)}${reclaim ? '&reclaim=1' : ''}`;
    return this.request('GET', `/api/ingest/transcriber/jobs?${q}`);
  }

  async transcriptAudio(id, file, dest) {
    const url = `/api/ingest/transcriber/jobs/${encodeURIComponent(id)}/audio/${encodeURIComponent(file)}`;
    const res = await fetch(this.base + url, { headers: this.auth, signal: AbortSignal.timeout(300000) });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`GET ${url} → ${res.status} ${text.slice(0, 200)}`);
    }
    await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(dest));
  }

  async downloadUpgrade(id, url, dest, expectedSha256, expectedBytes) {
    const expectedUrl = `/api/ingest/upgrades/${encodeURIComponent(id)}/package`;
    if (url !== expectedUrl || !/^[0-9a-f]{64}$/i.test(String(expectedSha256 || ''))) {
      throw new Error('Console returned invalid upgrade package details');
    }
    const res = await fetch(this.base + url, { headers: this.auth, signal: AbortSignal.timeout(30 * 60 * 1000) });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`GET ${url} → ${res.status} ${text.slice(0, 200)}`);
    }
    if (!res.body) throw new Error('Console returned an empty upgrade package');
    const tmp = `${dest}.${process.pid}.part`;
    const hash = crypto.createHash('sha256');
    let bytes = 0;
    const meter = new Transform({
      transform(chunk, _encoding, callback) {
        hash.update(chunk);
        bytes += chunk.length;
        callback(null, chunk);
      },
    });
    try {
      await pipeline(Readable.fromWeb(res.body), meter, fs.createWriteStream(tmp, { flags: 'wx' }));
      if (bytes !== Number(expectedBytes) || hash.digest('hex') !== expectedSha256.toLowerCase()) {
        throw new Error('Downloaded upgrade package failed its size or SHA-256 check');
      }
      fs.rmSync(dest, { force: true });
      fs.renameSync(tmp, dest);
      return { bytes };
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      throw err;
    }
  }

  upgradeStatus(id) { return this.request('POST', `/api/ingest/upgrades/${encodeURIComponent(id)}/status`, { json: { status: 'installing' } }); }

  transcriptResult(id, body) { return this.request('POST', `/api/ingest/transcriber/jobs/${encodeURIComponent(id)}`, { json: body, timeoutMs: 60000 }); }

  // ---- import servers
  jobs() { return this.request('GET', '/api/ingest/importer/jobs'); }

  putCursor(integrationId, stream, cursor) {
    return this.request('PUT', `/api/ingest/importer/cursors/${integrationId}/${encodeURIComponent(stream)}`, { json: { cursor } });
  }

  postStatus(integrationId, status) { return this.request('POST', `/api/ingest/importer/status/${integrationId}`, { json: status }); }

  /** Which of these platform ids are already archived (so big files are not downloaded twice). */
  known(integrationId, sourceRefs) { return this.request('POST', '/api/ingest/importer/known', { json: { integrationId, sourceRefs } }); }

  postChat(key, body) { return this.request('POST', `/api/ingest/chats/${encodeURIComponent(key)}`, { json: body }); }
}

module.exports = { ConsoleClient };
