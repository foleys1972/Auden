'use strict';
/**
 * Live view for one integration: calls being captured, and voice archived in a short window.
 * Every route requires recordings.live. Listing a row also requires recordings.search on that
 * row's org unit. Playback is not served here — it stays on the recording replay routes.
 */
const express = require('express');
const { db } = require('../db');
const { need } = require('../auth');
const audit = require('../services/audit');
const liveCalls = require('../services/live-calls');
const { wrap, HttpError, actor, id } = require('../http');

const WINDOW_MS = 15 * 60 * 1000;
const MAX_LOOKBACK_MS = 60 * 60 * 1000;
const MAX_ROWS = 100;

/** The integration, or 404 when it is missing or the user cannot watch its org unit. */
async function loadIntegration(req) {
  const integrationId = id(req.query.integrationId ?? (req.body && req.body.integrationId), 'integrationId');
  const { rows: [row] } = await db().query(
    'SELECT id, name, type, org_unit_id, enabled FROM integrations WHERE id = $1', [integrationId],
  );
  if (!row || !req.access.can('recordings.live', row.org_unit_id)) throw new HttpError(404, 'Integration not found');
  return row;
}

/** since, defaulting to 15 minutes ago and never older than an hour. */
function sinceOf(raw) {
  const now = Date.now();
  if (raw == null || raw === '') return new Date(now - WINDOW_MS);
  const since = new Date(raw);
  if (Number.isNaN(since.getTime())) throw new HttpError(400, 'since must be a time');
  const earliest = now - MAX_LOOKBACK_MS;
  return new Date(Math.max(since.getTime(), earliest));
}

module.exports = function liveViewRoutes() {
  const r = express.Router();

  // id, name and type only — never config, secrets or endpoints
  r.get('/integrations', need('recordings.live'), wrap(async (req, res) => {
    const search = new Set(req.access.units('recordings.search'));
    const units = req.access.units('recordings.live').filter((u) => search.has(u));
    if (!units.length) return res.json({ integrations: [] });
    const { rows } = await db().query(
      `SELECT id, name, type FROM integrations
       WHERE enabled AND org_unit_id = ANY($1::bigint[]) ORDER BY name`,
      [units],
    );
    res.json({ integrations: rows });
  }));

  r.get('/calls', need('recordings.live'), wrap(async (req, res) => {
    const integ = await loadIntegration(req);
    const calls = await liveCalls.list(req.access, { integrationId: Number(integ.id) });
    res.json({ calls, at: new Date().toISOString() });
  }));

  r.get('/recordings', need('recordings.live'), wrap(async (req, res) => {
    const integ = await loadIntegration(req);
    const since = sinceOf(req.query.since);
    const scope = req.access.units('recordings.search');
    const { rows } = await db().query(
      `SELECT r.id, r.start_time, r.end_time, r.duration_ms, r.direction, r.local_party, r.remote_party,
              r.counterparty, r.status, r.media_type, r.channel,
              t.display_name AS trader_name, o.id AS org_unit_id, o.name AS org_unit_name,
              lg.name AS logger_name,
              (SELECT string_agg(DISTINCT rt.name, ', ' ORDER BY rt.name)
               FROM recorders rt
               WHERE rt.role = 'router' AND rt.status->>'sipAddress' = ANY(r.router_hops)) AS router_name
       FROM recordings r
       LEFT JOIN traders t ON t.id = r.trader_id
       JOIN org_units o ON o.id = r.org_unit_id
       LEFT JOIN recorders lg ON lg.id = r.recorder_id AND lg.role = 'logger'
       WHERE r.integration_id = $1
         AND r.media_type = 'voice'
         AND r.status = 'archived'
         AND r.org_unit_id = ANY($2::bigint[])
         AND r.start_time >= $3
       ORDER BY r.start_time DESC
       LIMIT $4`,
      [integ.id, scope, since.toISOString(), MAX_ROWS],
    );
    for (const row of rows) {
      row.can = { replay: req.access.can('recordings.replay', row.org_unit_id) };
    }
    res.json({ rows, since: since.toISOString(), at: new Date().toISOString() });
  }));

  // once per integration selection; the polls themselves are not audited
  r.post('/watch', need('recordings.live'), wrap(async (req, res) => {
    const integ = await loadIntegration(req);
    await audit.record({
      ...actor(req), action: 'live.watch', targetType: 'integration', targetId: integ.id, details: { name: integ.name },
    });
    res.json({ ok: true });
  }));

  return r;
};
