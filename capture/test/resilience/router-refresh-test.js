#!/usr/bin/env node
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Router } = require('../../router/lib/router');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'siprec-router-refresh-'));
const pending = [];
const warnings = [];
const client = { placement: () => new Promise((resolve, reject) => pending.push({ resolve, reject })) };
const log = { info() {}, warn: (...args) => warnings.push(args), error: (...args) => warnings.push(args), debug() {} };
const r = new Router({ cfg: { cacheFile: path.join(temp, 'placement.json') }, client, log });
const applied = [];
r.vrc.setView = async (view) => { applied.push(view); };
r.failover.evacuate = () => {};

(async () => {
  try {
    const first = r.refreshView();
    const concurrent = r.refreshView();
    assert.strictEqual(pending.length, 1, 'overlapping refreshes must share one request');
    const v1 = { groups: [], sources: [{ match: '192.0.2.1' }] };
    pending[0].resolve(v1);
    await Promise.all([first, concurrent]);
    assert.strictEqual(r.view, v1);
    assert.strictEqual(applied.length, 1);

    const second = r.refreshView();
    assert.strictEqual(pending.length, 2, 'the next refresh must request a new view');
    const v2 = { groups: [], sources: [{ match: '192.0.2.2' }] };
    pending[1].resolve(v2);
    await second;
    assert.strictEqual(r.view, v2);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(r.cfg.cacheFile, 'utf8')), v2);

    const failed = r.refreshView();
    pending[2].reject(new Error('console unavailable'));
    await failed;
    assert.strictEqual(r.view, v2, 'a failed refresh must retain the last view');
    assert.ok(warnings.length, 'a failed refresh must be logged');

    const late = r.refreshView();
    r.stopped = true;
    pending[3].resolve(v1);
    await late;
    assert.strictEqual(r.view, v2, 'a stopped router must not apply a late response');
    assert.strictEqual(applied.length, 2);
    console.log('router refresh checks passed');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
})().catch((err) => { console.error(err); process.exitCode = 1; });
