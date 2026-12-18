'use strict';

const fs = require('fs');
const { addressValid } = require('../../common/addresses');

class SourceRefresh {
  constructor({ client, cfg, local, recorderId, log, stateFile }) {
    Object.assign(this, { client, cfg, local, recorderId, log, stateFile });
    this.confirmed = false;
    this.pending = null;
    if (fs.existsSync(stateFile)) {
      const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (!state || state.protocol !== 1 || !Array.isArray(state.routerPeers) ||
          !state.routerPeers.length || !state.routerPeers.every((ip) => addressValid(ip) && !ip.includes('/'))) {
        throw new Error('invalid source admission state; cannot safely start the logger');
      }
      this.cfg.sourceAdmissionRouters = state.routerPeers;
      this.cfg.sourceAdmissionEnforced = true;
    }
  }

  noteRouters(peers) {
    if (!Array.isArray(peers) || !peers.length || !peers.every((ip) => addressValid(ip) && !ip.includes('/'))) {
      throw new Error('console returned invalid router addresses for source admission');
    }
    const next = [...new Set([...(this.cfg.sourceAdmissionRouters || []), ...peers])];
    if (!this.cfg.sourceAdmissionEnforced || JSON.stringify(next) !== JSON.stringify(this.cfg.sourceAdmissionRouters)) {
      const tmp = `${this.stateFile}.${process.pid}.tmp`;
      try {
        fs.writeFileSync(tmp, JSON.stringify({ protocol: 1, routerPeers: next }));
        fs.renameSync(tmp, this.stateFile);
      } catch (err) {
        fs.rmSync(tmp, { force: true });
        throw err;
      }
      this.cfg.sourceAdmissionRouters = next;
      this.cfg.sourceAdmissionEnforced = true;
    }
  }

  apply(config) {
    if (!config || config.sourceAdmissionProtocol !== 1) {
      this.confirmed = false;
      return;
    }
    if (!config.recorder || String(config.recorder.id) !== String(this.recorderId) || !config.settings ||
        !Array.isArray(config.allowedSources) || !Array.isArray(config.settings.allowedSbcAddresses)) {
      throw new Error('console returned incomplete source configuration');
    }
    const base = this.local.allowedSbcAddresses === undefined
      ? config.settings.allowedSbcAddresses : this.local.allowedSbcAddresses;
    if (!Array.isArray(base) || !base.every(addressValid) || !config.allowedSources.every(addressValid)) {
      throw new Error('console or local source configuration contains an invalid address');
    }
    const next = [...new Set([...base, ...config.allowedSources])];
    this.noteRouters(config.routerPeers);
    if (JSON.stringify(next) !== JSON.stringify(this.cfg.allowedSbcAddresses)) {
      this.cfg.allowedSbcAddresses = next;
      this.log.info({ count: next.length }, 'source allowlist refreshed');
    }
    this.confirmed = true;
  }

  acknowledgement() {
    if (!this.confirmed) return undefined;
    return {
      protocol: 1,
      addresses: [...this.cfg.allowedSbcAddresses],
      allowAny: this.cfg.allowAnySource === true && this.cfg.allowedSbcAddresses.length === 0,
    };
  }

  async refresh() {
    if (this.pending) return this.pending;
    const run = (async () => {
      try {
        this.apply(await this.client.config({ timeoutMs: 15000 }));
      } catch (err) {
        this.confirmed = false;
        this.log.warn({ err: err.message }, 'source configuration refresh failed — keeping the current allowlist');
      }
    })();
    this.pending = run;
    try { await run; } finally { this.pending = null; }
  }
}

module.exports = { SourceRefresh };
