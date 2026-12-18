'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readUpgradeState, writeUpgradeState, upgradeResultOf } = require('../../recorder/lib/upgrade-state');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'siprec-upgrade-state-'));
const file = path.join(dir, 'state.json');
const log = { warn: (...args) => { throw new Error(JSON.stringify(args)); } };
try {
  const state = { id: 8, version: '1.0.8', status: 'completed' };
  writeUpgradeState(file, state);
  assert.strictEqual(upgradeResultOf(readUpgradeState(file, log)), null);
  writeUpgradeState(file, { ...state, status: 'agent-confirmed' });
  assert.deepStrictEqual(upgradeResultOf(readUpgradeState(file, log)),
    { id: 8, status: 'completed', version: '1.0.8', error: undefined });
  writeUpgradeState(file, { ...state, status: 'failed', error: 'rollback' });
  assert.strictEqual(upgradeResultOf(readUpgradeState(file, log)).status, 'failed');
  console.log('PASS logger reports completion only after installer confirmation');
} finally {
  fs.rmSync(file, { force: true });
  fs.rmSync(dir, { recursive: true, force: true });
}
