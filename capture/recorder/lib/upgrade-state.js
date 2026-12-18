'use strict';
const fs = require('fs');

function readUpgradeState(file, log) {
  if (!fs.existsSync(file)) return null;
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (!Number.isInteger(Number(state.id)) || !['installing', 'completed', 'agent-confirmed', 'failed'].includes(state.status) ||
        !/^\d+\.\d+\.\d+(?:\.\d+)?$/.test(String(state.version || ''))) {
      log.warn('ignoring invalid logger upgrade state file');
      return null;
    }
    if (state.status === 'installing' && Date.now() - fs.statSync(file).mtimeMs > 30 * 60 * 1000) {
      state.status = 'failed';
      state.error = 'Upgrade agent did not report a result within 30 minutes';
      writeUpgradeState(file, state);
    }
    return state;
  } catch (err) {
    log.warn({ err: err.message }, 'could not read logger upgrade state file');
    return null;
  }
}

function writeUpgradeState(file, state) {
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify({ ...state, updatedAt: new Date().toISOString() }));
  fs.renameSync(temporary, file);
}

function upgradeResultOf(state) {
  if (!state || !['agent-confirmed', 'failed'].includes(state.status)) return null;
  return {
    id: state.id, status: state.status === 'agent-confirmed' ? 'completed' : 'failed', version: state.version, error: state.error,
  };
}

module.exports = { readUpgradeState, writeUpgradeState, upgradeResultOf };
