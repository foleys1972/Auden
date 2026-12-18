'use strict';
/**
 * Identity mappings: (integration, kind, value) → trader, effective-dated.
 * An identity has at most one owner at any instant. Reassigning ends the old mapping and
 * starts a new one at the same moment, so calls before the change stay with the old owner.
 */
const { db } = require('../db');
const types = require('./integration-types');
const org = require('./org');
const { HttpError } = require('../http');

/** Same comparison as integration-types.normalize, applied to one identity inside recordings.identities. */
const NORM_SQL = `CASE
  WHEN $4 = 'phone' AND left(btrim(e.value->>'value'), 1) = '+' THEN '+' || regexp_replace(e.value->>'value', '\\D', '', 'g')
  WHEN $4 = 'phone' THEN regexp_replace(btrim(e.value->>'value'), '\\D', '', 'g')
  WHEN $4 = 'sipUri' THEN regexp_replace(lower(btrim(e.value->>'value')), '^sips?:', '')
  ELSE lower(btrim(e.value->>'value'))
END`;

const fmt = (d) => new Date(d).toISOString().replace('T', ' ').slice(0, 16);

/** Throws if [from, to) overlaps another mapping of the same identity. */
async function assertNoOverlap(c, { integrationId, kind, norm, from, to, ignoreId = null }) {
  const { rows } = await c.query(
    `SELECT i.id, i.valid_from, i.valid_to, t.display_name FROM trader_identities i JOIN traders t ON t.id = i.trader_id
     WHERE i.integration_id = $1 AND i.kind = $2 AND i.value_norm = $3 AND ($6::bigint IS NULL OR i.id <> $6)
       AND i.valid_from < COALESCE($5::timestamptz, 'infinity') AND COALESCE(i.valid_to, 'infinity') > $4::timestamptz
     LIMIT 1`, [integrationId, kind, norm, from, to, ignoreId],
  );
  if (rows[0]) {
    const r = rows[0];
    throw new HttpError(409, `Already assigned to ${r.display_name} from ${fmt(r.valid_from)}${r.valid_to ? ` to ${fmt(r.valid_to)}` : ' (current)'} — use Reassign to move it`, { conflictId: r.id });
  }
}

async function create(c, { integration, traderId, kind, value, validFrom, validTo = null, userId }) {
  if (!types.kindsOf(integration.type).includes(kind)) throw new HttpError(400, `"${kind}" is not an identity kind for ${types.TYPES[integration.type].label}`);
  const v = String(value || '').trim();
  if (!v || v.length > 200) throw new HttpError(400, 'Identity value is required (max 200 characters)');
  const norm = types.normalize(kind, v);
  if (!norm) throw new HttpError(400, 'Identity value is not valid');
  const from = validFrom ? new Date(validFrom) : new Date();
  if (Number.isNaN(from.getTime())) throw new HttpError(400, 'validFrom must be a date');
  const to = validTo ? new Date(validTo) : null;
  if (to && to <= from) throw new HttpError(400, 'End must be after start');
  await assertNoOverlap(c, { integrationId: integration.id, kind, norm, from: from.toISOString(), to: to && to.toISOString() });
  const { rows: [row] } = await c.query(
    `INSERT INTO trader_identities (trader_id, integration_id, kind, value, value_norm, valid_from, valid_to, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
    [traderId, integration.id, kind, v, norm, from.toISOString(), to && to.toISOString(), userId],
  );
  const attributed = await attribute(c, { integrationId: integration.id, identityId: row.id, traderId, kind, value: v, norm, from, to });
  return { ...row, attributed };
}

/**
 * Files existing calls under the person this identity now belongs to.
 * Only calls that have no person yet, on this integration, inside the mapping's dates.
 * A call with no line moves to the person's org unit, which is where a new call would be filed.
 * Retention is extended when the person's desk keeps calls for longer, and never shortened.
 */
async function attribute(c, { integrationId, identityId, traderId, kind, value, norm, from, to }) {
  const { rows } = await c.query(
    `SELECT r.id, r.start_time, r.line_id, r.org_unit_id, r.retention_days, r.retention_until
     FROM recordings r
     WHERE r.integration_id = $1 AND r.trader_id IS NULL
       AND r.start_time >= $2 AND ($3::timestamptz IS NULL OR r.start_time < $3)
       AND (
         EXISTS (SELECT 1 FROM recording_participants p WHERE p.recording_id = r.id AND p.kind = $4 AND p.value_norm = $5)
         OR EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(r.identities, '[]'::jsonb)) e(value)
                    WHERE e.value->>'kind' = $4 AND ${NORM_SQL} = $5)
       )`,
    [integrationId, from.toISOString(), to && to.toISOString(), kind, norm],
  );
  const { rows: [trader] } = await c.query('SELECT org_unit_id FROM traders WHERE id = $1', [traderId]);
  const match = `identity ${kind}=${value}`;
  for (const r of rows) {
    let orgUnitId = r.org_unit_id;
    let days = r.retention_days;
    let until = r.retention_until;
    if (!r.line_id && Number(trader.org_unit_id) !== Number(r.org_unit_id)) {
      orgUnitId = trader.org_unit_id;
      const ret = await org.effectiveRetention({ orgUnitId, traderId, start: r.start_time }, c);
      const next = new Date(new Date(r.start_time).getTime() + ret.days * 86400000);
      if (next > new Date(r.retention_until)) { days = ret.days; until = next.toISOString(); }
    }
    await c.query(
      `UPDATE recordings SET trader_id = $2, identity_id = $3, trader_match = $4, org_unit_id = $5, retention_days = $6, retention_until = $7
       WHERE id = $1 AND trader_id IS NULL`,
      [r.id, traderId, identityId, match, orgUnitId, days, until],
    );
  }
  if (rows.length) await c.query('SELECT refresh_recording_search(id) FROM recordings WHERE id = ANY($1::bigint[])', [rows.map((r) => r.id)]);
  await c.query(
    `UPDATE recording_participants p SET trader_id = $1
     FROM recordings r
     WHERE p.recording_id = r.id AND r.integration_id = $2
       AND r.start_time >= $3 AND ($4::timestamptz IS NULL OR r.start_time < $4)
       AND p.kind = $5 AND p.value_norm = $6 AND p.trader_id IS NULL`,
    [traderId, integrationId, from.toISOString(), to && to.toISOString(), kind, norm],
  );
  return rows.length;
}

async function end(c, identity, at, userId) {
  if (identity.valid_to) throw new HttpError(409, 'This mapping has already ended');
  const when = at ? new Date(at) : new Date();
  if (Number.isNaN(when.getTime()) || when <= new Date(identity.valid_from)) throw new HttpError(400, 'End must be after the mapping started');
  const { rows: [row] } = await c.query(
    'UPDATE trader_identities SET valid_to = $2, ended_by = $3 WHERE id = $1 AND valid_to IS NULL RETURNING *', [identity.id, when.toISOString(), userId],
  );
  return row;
}

/**
 * Counts identities seen on calls that matched nobody (the "unmapped" work list).
 * Rows are written in one fixed order (kind, then normalised value), so two calls between the same
 * parties archived at the same moment lock them in the same order and cannot deadlock.
 * @param {Array<{kind:string, value:string}>} items
 */
async function recordSightings(c, integrationId, items) {
  const byKey = new Map();
  for (const it of items || []) {
    if (!it || !it.kind || it.value == null || String(it.value).trim() === '') continue;
    const value = String(it.value).trim().slice(0, 300);
    const norm = types.normalize(it.kind, value);
    byKey.set(`${it.kind}\u0000${norm}`, { kind: it.kind, value, norm });
  }
  const rows = [...byKey.values()].sort((a, b) => (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : a.norm < b.norm ? -1 : a.norm > b.norm ? 1 : 0));
  for (const r of rows) {
    await c.query(
      `INSERT INTO identity_sightings (integration_id, kind, value, value_norm) VALUES ($1,$2,$3,$4)
       ON CONFLICT (integration_id, kind, value_norm) DO UPDATE SET last_seen = now(), calls = identity_sightings.calls + 1, value = EXCLUDED.value`,
      [integrationId, r.kind, r.value, r.norm],
    );
  }
}

/**
 * Finds the person behind a call. Tries each identity the call carried, in order, at the call's start time.
 * Unmatched identities are recorded as sightings for the "unmapped" work list.
 * @returns {{traderId:number, identityId:number, match:string}|null}
 */
async function resolve(c, { integrationId, identities = [], at }) {
  if (!integrationId || !identities.length) return null;
  for (const idn of identities) {
    const norm = types.normalize(idn.kind, idn.value);
    const { rows: [m] } = await c.query(
      `SELECT id, trader_id FROM trader_identities WHERE integration_id = $1 AND kind = $2 AND value_norm = $3
         AND valid_from <= $4 AND (valid_to IS NULL OR valid_to > $4) LIMIT 1`, [integrationId, idn.kind, norm, at],
    );
    if (m) return { traderId: m.trader_id, identityId: m.id, match: `${idn.kind}=${idn.value}` };
  }
  await recordSightings(c, integrationId, identities);
  return null;
}

module.exports = { create, end, resolve, assertNoOverlap, recordSightings };
