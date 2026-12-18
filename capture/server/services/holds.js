'use strict';
/**
 * Legal holds. A hold's scope selects recordings (explicit list, trader, line or org unit,
 * optionally within a date range). Matching recordings are materialised into legal_hold_items;
 * holds with no end date also capture new recordings at ingest. Held recordings are never purged.
 */
const { db } = require('../db');

const SCOPE_TYPES = ['recordings', 'trader', 'line', 'org_unit'];

function validateScope(scope) {
  if (!scope || !SCOPE_TYPES.includes(scope.type)) return `scope.type must be one of ${SCOPE_TYPES.join(', ')}`;
  if (!Array.isArray(scope.ids) || !scope.ids.length || !scope.ids.every((i) => Number.isInteger(Number(i)))) {
    return 'scope.ids must be a non-empty list of ids';
  }
  for (const k of ['from', 'to']) {
    if (scope[k] && Number.isNaN(Date.parse(scope[k]))) return `scope.${k} must be a date`;
  }
  if (scope.from && scope.to && Date.parse(scope.from) > Date.parse(scope.to)) return 'scope.from must be before scope.to';
  return null;
}

/**
 * SQL condition (on alias r) selecting recordings in a scope, limited to the user's org units.
 * @returns {{sql:string, params:any[]}}
 */
function scopeCondition(scope, allowedOrgIds, firstParam = 1) {
  const params = [];
  const p = (v) => { params.push(v); return `$${firstParam + params.length - 1}`; };
  const ids = scope.ids.map(Number);
  const conds = [`r.org_unit_id = ANY(${p(allowedOrgIds)}::bigint[])`, "r.status <> 'purged'"];
  if (scope.type === 'recordings') conds.push(`r.id = ANY(${p(ids)}::bigint[])`);
  if (scope.type === 'trader') conds.push(`r.trader_id = ANY(${p(ids)}::bigint[])`);
  if (scope.type === 'line') conds.push(`r.line_id = ANY(${p(ids)}::bigint[])`);
  if (scope.type === 'org_unit') {
    conds.push(`r.org_unit_id IN (WITH RECURSIVE s AS (
        SELECT id FROM org_units WHERE id = ANY(${p(ids)}::bigint[])
        UNION ALL SELECT o.id FROM org_units o JOIN s ON o.parent_id = s.id) SELECT id FROM s)`);
  }
  if (scope.from) conds.push(`r.start_time >= ${p(scope.from)}`);
  if (scope.to) conds.push(`r.start_time <= ${p(scope.to)}`);
  return { sql: conds.join(' AND '), params };
}

async function preview(scope, allowedOrgIds) {
  const c = scopeCondition(scope, allowedOrgIds);
  const { rows } = await db().query(
    `SELECT COUNT(*)::int AS n, MIN(r.start_time) AS first, MAX(r.start_time) AS last FROM recordings r WHERE ${c.sql}`, c.params,
  );
  return rows[0];
}

/** Adds every matching recording to the hold. @returns number added */
async function materialise(client, holdId, scope, allowedOrgIds) {
  const c = scopeCondition(scope, allowedOrgIds, 2);
  const { rowCount } = await client.query(
    `INSERT INTO legal_hold_items (hold_id, recording_id)
     SELECT $1, r.id FROM recordings r WHERE ${c.sql}
     ON CONFLICT DO NOTHING`, [holdId, ...c.params],
  );
  return rowCount;
}

/** Called at ingest: attach a new recording to every active, open-ended hold whose scope matches. */
async function applyToNewRecording(client, recordingId) {
  const { rows: holds } = await client.query(
    "SELECT id, scope FROM legal_holds WHERE status = 'active' AND scope->>'type' <> 'recordings'",
  );
  const added = [];
  for (const h of holds) {
    if (h.scope.to && Date.parse(h.scope.to) < Date.now()) continue;
    const c = scopeCondition(h.scope, await allOrgIds(client), 3);
    const { rowCount } = await client.query(
      `INSERT INTO legal_hold_items (hold_id, recording_id)
       SELECT $1, r.id FROM recordings r WHERE r.id = $2 AND ${c.sql} ON CONFLICT DO NOTHING`,
      [h.id, recordingId, ...c.params],
    );
    if (rowCount) added.push(h.id);
  }
  return added;
}

async function allOrgIds(client) {
  const { rows } = await client.query('SELECT id FROM org_units');
  return rows.map((r) => r.id);
}

/** Active holds covering a recording. */
async function activeHoldsFor(recordingId, client = db()) {
  const { rows } = await client.query(
    `SELECT h.id, h.name, h.case_ref FROM legal_hold_items i JOIN legal_holds h ON h.id = i.hold_id
     WHERE i.recording_id = $1 AND h.status = 'active' ORDER BY h.id`, [recordingId],
  );
  return rows;
}

module.exports = { SCOPE_TYPES, validateScope, scopeCondition, preview, materialise, applyToNewRecording, activeHoldsFor };
