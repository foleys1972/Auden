'use strict';
/**
 * Calls the loggers are recording right now, taken from their heartbeats.
 * Read-only: sightings are recorded at archive time, not here.
 * A call is included only when the user holds recordings.search on its org unit
 * (the matched trader's unit, otherwise the logger's).
 */
const { db } = require('../db');
const topology = require('./topology');
const types = require('./integration-types');

/**
 * @param {import('./access').Access} access
 * @param {{ integrationId?: number|null }} [opts]  when set, only that integration
 */
async function list(access, opts = {}) {
  const integrationId = opts.integrationId == null ? null : Number(opts.integrationId);
  const { rows: loggers } = await db().query(
    `SELECT r.id, r.name, r.org_unit_id, r.integration_id, r.last_seen_at, r.status, i.name AS integration_name
     FROM recorders r LEFT JOIN integrations i ON i.id = r.integration_id
     WHERE r.role = 'logger' AND r.enabled`,
  );
  const { rows: ints } = await db().query('SELECT id, name, type FROM integrations');
  const intById = new Map(ints.map((i) => [Number(i.id), i]));
  const { rows: routers } = await db().query(
    `SELECT name, status->>'sipAddress' AS sip_address FROM recorders WHERE role = 'router' AND enabled AND status->>'sipAddress' IS NOT NULL`,
  );
  const routerByHop = new Map(routers.map((r) => [r.sip_address, r.name]));

  const calls = [];
  for (const l of loggers) {
    if (!topology.isOnline(l)) continue;
    for (const c of ((l.status || {}).liveCalls || [])) {
      const callIntegrationId = c.sourceIntegrationId && intById.has(Number(c.sourceIntegrationId)) ? Number(c.sourceIntegrationId) : Number(l.integration_id) || null;
      if (integrationId != null && callIntegrationId !== integrationId) continue;
      calls.push({ logger: l, call: c, integrationId: callIntegrationId });
    }
  }
  const keys = [];
  for (const x of calls) {
    for (const idn of (x.call.identities || []).slice(0, 8)) {
      if (!x.integrationId || !idn || !idn.kind || idn.value == null) continue;
      keys.push({ integration_id: x.integrationId, kind: String(idn.kind), norm: types.normalize(idn.kind, idn.value) });
    }
  }
  const people = new Map(); // `${integration}|${kind}|${norm}` -> trader
  if (keys.length) {
    const { rows } = await db().query(
      `SELECT DISTINCT ON (ti.integration_id, ti.kind, ti.value_norm) ti.integration_id, ti.kind, ti.value_norm,
              t.id AS trader_id, t.display_name, t.org_unit_id, t.left_at
       FROM jsonb_to_recordset($1::jsonb) AS k(integration_id bigint, kind text, norm text)
       JOIN trader_identities ti ON ti.integration_id = k.integration_id AND ti.kind = k.kind AND ti.value_norm = k.norm
            AND ti.valid_from <= now() AND (ti.valid_to IS NULL OR ti.valid_to > now())
       JOIN traders t ON t.id = ti.trader_id`,
      [JSON.stringify(keys)],
    );
    for (const p of rows) people.set(`${p.integration_id}|${p.kind}|${p.value_norm}`, p);
  }

  const out = [];
  for (const { logger, call, integrationId: callIntegrationId } of calls) {
    // the first identity that matches a person is the recorded party (local identities come first)
    let person = null;
    for (const idn of (call.identities || [])) {
      if (!idn || idn.value == null) continue;
      const p = people.get(`${callIntegrationId}|${idn.kind}|${types.normalize(idn.kind, idn.value)}`);
      if (p) { person = p; break; }
    }
    const orgUnitId = person ? person.org_unit_id : logger.org_unit_id;
    if (!access.can('recordings.search', orgUnitId)) continue;
    const integ = intById.get(callIntegrationId);
    out.push({
      id: `${logger.id}:${call.key}`,
      kind: call.kind === 'cisco' ? 'cisco' : call.kind === 'vrcommand' ? 'vrcommand' : 'siprec',
      startTime: call.startTime,
      trader: person ? { id: Number(person.trader_id), name: person.display_name, left: !!person.left_at } : null,
      localParty: call.localParty || null,
      remoteParty: call.remoteParty || null,
      streams: Number(call.streams) || 0,
      logger: logger.name,
      router: [...new Set((call.routers || []).map((h) => routerByHop.get(h)).filter(Boolean))].sort().join(', ') || null,
      source: integ ? integ.name : null,
      integrationId: callIntegrationId,
    });
  }
  out.sort((a, b) => String(b.startTime).localeCompare(String(a.startTime)));
  return out;
}

module.exports = { list };
