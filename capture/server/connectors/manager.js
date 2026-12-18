'use strict';
/**
 * Starts a connector for every enabled integration that has one (BT WBA today), restarts it when its
 * settings, secrets or server pool change, and stops it when the integration is disabled or deleted.
 * Runs inside the console process for now; each connector can later move to its own Windows service.
 */
const { db } = require('../db');
const { WbaConnector } = require('./wba');

const CONNECTORS = { bt_wba: WbaConnector };

function startConnectorManager(log) {
  const running = new Map(); // integration id -> { connector, signature }

  const sync = async () => {
    try {
      const { rows } = await db().query(
        `SELECT i.id, i.type, i.updated_at,
           (SELECT COALESCE(MAX(e.updated_at)::text, '') || ':' || COUNT(*) FROM integration_endpoints e WHERE e.integration_id = i.id) AS pool
         FROM integrations i WHERE i.enabled AND i.type = ANY($1::text[])`, [Object.keys(CONNECTORS)],
      );
      const want = new Map(rows.map((r) => [r.id, `${r.updated_at.toISOString()}|${r.pool}`]));
      for (const [id, run] of running) {
        if (!want.has(id) || want.get(id) !== run.signature) {
          run.connector.stop();
          running.delete(id);
          if (!want.has(id)) {
            await db().query("UPDATE integrations SET status = 'not_running', status_detail = 'disabled' WHERE id = $1", [id]).catch(() => {});
            await db().query("UPDATE integration_endpoints SET status = 'unknown', status_detail = NULL WHERE integration_id = $1", [id]).catch(() => {});
          }
          log.info({ integration: id }, want.has(id) ? 'connector settings changed — restarting' : 'connector stopped');
        }
      }
      for (const r of rows) {
        if (running.has(r.id)) continue;
        const connector = new CONNECTORS[r.type](r.id, log);
        running.set(r.id, { connector, signature: want.get(r.id) });
        connector.start();
        log.info({ integration: r.id, type: r.type }, 'connector started');
      }
    } catch (err) {
      log.error({ err }, 'connector manager sync failed');
    }
  };
  sync();
  const timer = setInterval(sync, 10000);
  return { stop: () => { clearInterval(timer); for (const r of running.values()) r.connector.stop(); }, running };
}

module.exports = { startConnectorManager };
