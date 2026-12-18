'use strict';

/** Runtime state for whether this Node process has authenticated to drachtio (control plane). */
let state = {
  status: 'unknown',
  detail: 'not initialized'
};

function setDrachtioAppState(next) {
  state = {
    status: typeof next.status === 'string' ? next.status : state.status,
    detail: typeof next.detail === 'string' ? next.detail : state.detail
  };
}

function getDrachtioAppState() {
  return { ...state };
}

module.exports = { setDrachtioAppState, getDrachtioAppState };
