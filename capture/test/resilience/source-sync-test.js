#!/usr/bin/env node
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SourceRefresh } = require('../../recorder/lib/source-refresh');
const admission = require('../../server/services/source-admission');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'siprec-source-sync-'));
const stateFile = path.join(tmp, 'state.json');
const events = [];
const log = { info() {}, warn: (...args) => events.push(args), error: (...args) => events.push(args) };
const cfg = { allowedSbcAddresses: ['192.0.2.1'], allowAnySource: false };
const config = (sources) => ({
  sourceAdmissionProtocol: 1, recorder: { id: 8 }, routerPeers: ['192.0.2.1'],
  settings: { allowedSbcAddresses: ['198.51.100.0/24'] }, allowedSources: sources,
});
let next;
const client = { config: () => next() };
const refresh = new SourceRefresh({ client, cfg, local: { allowedSbcAddresses: ['192.0.2.1'] }, recorderId: 8, log, stateFile });

(async () => {
  try {
    let resolve;
    let requests = 0;
    next = () => { requests++; return new Promise((r) => { resolve = r; }); };
    const first = refresh.refresh();
    const overlap = refresh.refresh();
    assert.strictEqual(requests, 1, 'overlapping polls share a request');
    assert.strictEqual(refresh.acknowledgement(), undefined, 'an unapplied configuration is not acknowledged');
    resolve(config(['203.0.113.1']));
    await Promise.all([first, overlap]);
    assert.deepStrictEqual(cfg.allowedSbcAddresses, ['192.0.2.1', '203.0.113.1'], 'local override is preserved');
    assert.deepStrictEqual(refresh.acknowledgement().addresses, cfg.allowedSbcAddresses);
    assert.strictEqual(cfg.sourceAdmissionEnforced, true);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(stateFile, 'utf8')).routerPeers, ['192.0.2.1']);

    next = async () => config(['999.0.0.1']);
    await refresh.refresh();
    assert.deepStrictEqual(cfg.allowedSbcAddresses, ['192.0.2.1', '203.0.113.1'], 'malformed refresh does not replace the good list');
    assert.strictEqual(refresh.acknowledgement(), undefined);
    assert.ok(events.length, 'malformed refresh is logged');
    next = async () => { throw new Error('console unreachable'); };
    await refresh.refresh();
    assert.deepStrictEqual(cfg.allowedSbcAddresses, ['192.0.2.1', '203.0.113.1'], 'failed refresh keeps the good list');
    next = async () => config(['203.0.113.2']);
    await refresh.refresh();
    assert.deepStrictEqual(cfg.allowedSbcAddresses, ['192.0.2.1', '203.0.113.2'], 'subsequent valid refresh applies removals and additions');
    const restarted = new SourceRefresh({ client, cfg: {}, local: {}, recorderId: 8, log, stateFile });
    assert.strictEqual(restarted.cfg.sourceAdmissionEnforced, true, 'router proof remains enforced after restart');
    assert.strictEqual(restarted.acknowledgement(), undefined, 'cached state is not a fresh acknowledgement');

    const online = (n) => n.online;
    const router = { online: true, status: { sourceAdmissionProtocol: 1 } };
    const logger = (addresses) => ({ online: true, status: { sourceAdmission: { protocol: 1, addresses, allowAny: false } } });
    const a = logger(['203.0.113.0/24']);
    const b = logger(['203.0.113.1']);
    assert.strictEqual(admission.ready('203.0.113.0/24', [a, b], [router], online), false, 'one IP does not cover a CIDR source');
    b.status.sourceAdmission.addresses = ['203.0.113.0/24'];
    assert.strictEqual(admission.ready('203.0.113.0/24', [a, b], [router], online), true);
    delete b.status.sourceAdmission;
    assert.strictEqual(admission.ready('203.0.113.1', [a, b], [router], online), false, 'legacy loggers cannot acknowledge a new source');
    assert.strictEqual(admission.ready('203.0.113.1', [a], [{ online: true, status: {} }], online), false, 'legacy routers cannot publish a new source');
    assert.strictEqual(admission.ready('203.0.113.1', [{ ...a, online: false }], [router], online), false, 'stale acknowledgement is not enough');
    console.log('source sync and readiness checks passed');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})().catch((err) => { console.error(err); process.exitCode = 1; });
