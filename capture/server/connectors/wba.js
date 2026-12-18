'use strict';
/**
 * BT TradeSense WBA connector. One instance per enabled bt_wba integration.
 *
 *  - Server pool, failover: tries servers in priority order; returns to the preferred one on reconnect.
 *  - Authenticates with the integration's stored token; answers "reauth_required" without dropping.
 *  - Subscribes to call events; after every (re)connect asks for everything since the last event
 *    it stored (get_events), so outages leave no gaps. Duplicates are dropped by event id.
 *  - Keepalive ping every 30 s; a silent connection is dropped after 75 s.
 *  - Writes live per-server health (up/down + reason) for the Integrations page.
 *
 * WIRE PROTOCOL — ASSUMED until BT's WBA API documentation is available:
 *   → {type:"auth", token}            ← {type:"auth_ok"} | {type:"auth_failed", reason}
 *   → {type:"subscribe", categories:["calls"]}
 *   → {type:"get_events", start_time} ← {type:"events", events:[event…]}
 *   ← {type:"event", category:"calls", id, time, data:{…}}   (see services/call-events.js)
 *   ← {type:"reauth_required"}        → {type:"auth", token}
 *   → {type:"ping"}                   ← {type:"pong"}
 */
const WebSocket = require('ws');
const { db } = require('../db');
const secrets = require('../services/secrets');
const callEvents = require('../services/call-events');

const BACKFILL_MARGIN_MS = 60000;   // re-read a minute before the cursor; duplicates are dropped
const FIRST_BACKFILL_MS = 15 * 60000;
const PING_MS = 30000;
const SILENCE_MS = 75000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class WbaConnector {
  constructor(integrationId, log) {
    this.id = integrationId;
    this.log = log.child ? log.child({ connector: 'wba', integration: integrationId }) : log;
    this.stopped = false;
    this.ws = null;
    this.stats = { events: 0, duplicates: 0, matched: 0, reconnects: 0 };
  }

  start() { this.loop().catch((err) => this.log.error({ err }, 'WBA connector loop crashed')); }

  stop() {
    this.stopped = true;
    if (this.ws) try { this.ws.terminate(); } catch { /* closed */ }
  }

  async load() {
    const { rows: [i] } = await db().query('SELECT * FROM integrations WHERE id = $1', [this.id]);
    if (!i) return null;
    // servers in maintenance are skipped: the connector fails over to the next one in the pool
    const { rows: eps } = await db().query("SELECT * FROM integration_endpoints WHERE integration_id = $1 AND enabled AND mode = 'active' ORDER BY priority, id", [this.id]);
    return { integ: i, eps, token: secrets.open(i.secrets).token };
  }

  async setEndpoint(ep, status, detail) {
    await db().query('UPDATE integration_endpoints SET status = $2, status_detail = $3, last_seen_at = CASE WHEN $2 = \'up\' THEN now() ELSE last_seen_at END WHERE id = $1',
      [ep.id, status, detail ? String(detail).slice(0, 300) : null]);
  }

  async setIntegration(status, detail) {
    await db().query('UPDATE integrations SET status = $2, status_detail = $3 WHERE id = $1', [this.id, status, detail ? String(detail).slice(0, 300) : null]);
  }

  async loop() {
    while (!this.stopped) {
      const cfg = await this.load();
      if (!cfg) return;
      if (!cfg.eps.length) { await this.setIntegration('error', 'no server in service (all in maintenance or none configured)'); await sleep(10000); continue; }
      if (!cfg.token) { await this.setIntegration('error', 'no API token stored'); await sleep(10000); continue; }
      let connectedOnce = false;
      for (const ep of cfg.eps) {
        if (this.stopped) return;
        try {
          await this.session(ep, cfg);
          connectedOnce = true;
          break; // a session ended after being up: start again from the preferred server
        } catch (err) {
          this.log.warn({ server: ep.name, err: err.message }, 'WBA server unavailable — trying next in pool');
          await this.setEndpoint(ep, 'down', err.message);
        }
      }
      if (this.stopped) return;
      if (!connectedOnce) await this.setIntegration('error', 'no WBA server reachable');
      this.stats.reconnects++;
      await sleep(Math.max(1, Number(cfg.integ.config.reconnectSeconds) || 5) * 1000);
    }
  }

  /** One connection to one server. Rejects if it never got up; resolves when an established session ends. */
  session(ep, { integ, token }) {
    return new Promise((resolve, reject) => {
      let up = false;
      let lastMsg = Date.now();
      let pinger = null;
      const ws = new WebSocket(ep.address, { handshakeTimeout: 10000 });
      this.ws = ws;
      const send = (o) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(o)); };
      const finish = async (reason) => {
        clearInterval(pinger);
        if (up) {
          await this.setEndpoint(ep, 'down', reason).catch(() => {});
          await this.setIntegration('degraded', `lost ${ep.name}: ${reason}`).catch(() => {});
          this.log.warn({ server: ep.name, reason }, 'WBA connection lost — reconnecting');
          resolve();
        } else reject(new Error(reason));
      };
      const authTimer = setTimeout(() => { if (!up) { ws.terminate(); } }, 15000);

      ws.on('open', () => send({ type: 'auth', token }));
      ws.on('message', async (raw) => {
        lastMsg = Date.now();
        let m;
        try { m = JSON.parse(raw.toString()); } catch { return; }
        try {
          if (m.type === 'auth_ok') {
            if (up) return; // re-authentication answered
            up = true;
            clearTimeout(authTimer);
            await this.setEndpoint(ep, 'up', null);
            await this.setIntegration('connected', `connected to ${ep.name}`);
            send({ type: 'subscribe', categories: ['calls'] });
            const { rows: [{ cursor_at: cur }] } = await db().query('SELECT cursor_at FROM integrations WHERE id = $1', [this.id]);
            const since = cur ? new Date(new Date(cur).getTime() - BACKFILL_MARGIN_MS) : new Date(Date.now() - FIRST_BACKFILL_MS);
            send({ type: 'get_events', start_time: since.toISOString() });
            this.log.info({ server: ep.name, backfillFrom: since.toISOString() }, 'WBA connected');
            pinger = setInterval(() => {
              if (Date.now() - lastMsg > SILENCE_MS) { ws.terminate(); return; }
              send({ type: 'ping' });
            }, PING_MS);
          } else if (m.type === 'auth_failed') {
            ws.close();
            return;
          } else if (m.type === 'reauth_required') {
            send({ type: 'auth', token: secrets.open((await db().query('SELECT secrets FROM integrations WHERE id = $1', [this.id])).rows[0].secrets).token });
            this.log.info({ server: ep.name }, 'WBA re-authentication requested — re-sent token without reconnecting');
          } else if (m.type === 'event') {
            await this.handle(m);
          } else if (m.type === 'events' && Array.isArray(m.events)) {
            let n = 0;
            for (const e of m.events) { const r = await this.handle(e); if (!r.duplicate) n++; }
            if (n) this.log.info({ server: ep.name, events: n }, 'WBA backfill applied');
          }
        } catch (err) {
          this.log.error({ err: err.message }, 'WBA message handling failed');
        }
      });
      ws.on('close', (code, reason) => { clearTimeout(authTimer); finish(up ? `closed (${code}${reason ? ` ${reason}` : ''})` : `could not authenticate or connect (${code}${reason ? ` ${reason}` : ''})`); });
      ws.on('error', (err) => { clearTimeout(authTimer); if (!up) { ws.removeAllListeners('close'); try { ws.terminate(); } catch { /* */ } finish(err.message); } });
      void integ;
    });
  }

  async handle(msg) {
    const r = await callEvents.ingestEvent(this.id, msg);
    if (r.duplicate) this.stats.duplicates++; else this.stats.events++;
    if (r.matched) this.stats.matched++;
    return r;
  }
}

module.exports = { WbaConnector };
