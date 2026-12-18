#!/usr/bin/env node
'use strict';
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { ConsoleClient } = require('../../common/console-client');

const payload = Buffer.from('signed release package test payload');
const digest = crypto.createHash('sha256').update(payload).digest('hex');
let requests = 0;
const server = http.createServer((req, res) => {
  requests += 1;
  assert.strictEqual(req.headers.authorization, 'Bearer test-token');
  if (req.url !== '/api/ingest/upgrades/7/package') {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, { 'Content-Length': String(payload.length), 'Content-Type': 'application/zip' });
  res.end(payload);
});

(async () => {
  const address = await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address())));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'siprec-upgrade-download-'));
  const client = new ConsoleClient({ consoleUrl: `http://127.0.0.1:${address.port}`, token: 'test-token' });
  const goodPath = path.join(dir, '7.zip');
  const badPath = path.join(dir, '8.zip');
  try {
    const result = await client.downloadUpgrade(7, '/api/ingest/upgrades/7/package', goodPath, digest, payload.length);
    assert.strictEqual(result.bytes, payload.length);
    assert.deepStrictEqual(fs.readFileSync(goodPath), payload);
    await assert.rejects(client.downloadUpgrade(7, '/api/ingest/upgrades/7/package', badPath, '0'.repeat(64), payload.length),
      /size or SHA-256 check/);
    assert.strictEqual(fs.existsSync(badPath), false);
    await assert.rejects(client.downloadUpgrade(8, '/api/ingest/upgrades/7/package', badPath, digest, payload.length),
      /invalid upgrade package details/);
    assert.strictEqual(requests, 2);
    console.log('PASS  upgrade downloads are authenticated, URL-bound, size-checked and SHA-256-verified');
  } finally {
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    fs.rmSync(dir, { recursive: true, force: true });
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
