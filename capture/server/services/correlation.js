'use strict';
/**
 * Correlation: pairs call metadata (source_calls, e.g. from BT WBA) with recordings, both ways —
 * a new event looks for its recording, a new recording looks for its events — then enriches the
 * recording. Rules, strongest first:
 *   1. sip_call_id     the SBC's original Call-ID carried in SIPREC metadata equals WBA's sip_call_id
 *   2. time+identity   started within ±15 s and the recording carried the same extension / turret / login
 * A WBA feed only enriches the SIPREC integration it is assigned to. An unassigned feed matches nothing.
 * The archived audio and metadata.json are never modified: changes go to the recording row and are
 * recorded in recording_enrichments plus the audit trail. Retention is extended if the new desk or
 * line requires longer; it is never shortened.
 */
const { db, tx } = require('../db');
const org = require('./org');
const identities = require('./identities');
const audit = require('./audit');
const customFields = require('./custom-fields');

const WINDOW_MS = 15000;

const normDirection = (d) => {
  if (!d) return null;
  if (/internal|intercom.*in.*out|both/i.test(d)) return 'internal';
  if (/out/i.test(d)) return 'outbound';
  if (/in/i.test(d)) return 'inbound';
  return null;
};

function callIdentities(call) {
  const out = [];
  if (call.login) out.push({ kind: 'login', value: call.login });
  if (call.turret) out.push({ kind: 'turret', value: call.turret });
  if (call.local_extension) out.push({ kind: 'extension', value: call.local_extension });
  return out;
}

/** Applies a matched call's metadata to a recording (inside a transaction). */
async function enrich(c, call, rec, rule) {
  // person: WBA identity mappings at the time of the call (login, then turret, then extension)
  const hit = await identities.resolve(c, { integrationId: call.integration_id, identities: callIdentities(call), at: rec.start_time.toISOString() });
  let traderId = hit ? hit.traderId : null;
  let traderMatch = hit ? `wba ${hit.match}` : null;
  if (!traderId && call.login) {
    const { rows: [t] } = await c.query('SELECT id FROM traders WHERE lower(login) = lower($1) AND (left_at IS NULL OR left_at > $2)', [call.login, rec.start_time]);
    if (t) { traderId = t.id; traderMatch = 'wba login'; }
  }
  // line: by the extension pair WBA reports
  let line = null;
  if (call.local_extension) {
    const { rows: [l] } = await c.query(
      `SELECT id, org_unit_id, counterparty FROM lines WHERE local_extension = $1 AND ($2::text IS NULL OR remote_extension = $2)
       ORDER BY (remote_extension = $2) DESC NULLS LAST LIMIT 1`, [call.local_extension, call.remote_extension],
    );
    line = l || null;
  }
  let orgUnitId = rec.org_unit_id;
  if (line) orgUnitId = line.org_unit_id;
  else if (traderId) orgUnitId = (await c.query('SELECT org_unit_id FROM traders WHERE id = $1', [traderId])).rows[0].org_unit_id;

  const before = {
    trader_id: rec.trader_id, line_id: rec.line_id, org_unit_id: rec.org_unit_id, direction: rec.direction, call_ref: rec.call_ref,
    counterparty: rec.counterparty, trader_match: rec.trader_match, retention_days: rec.retention_days, retention_until: rec.retention_until,
  };
  const after = {
    trader_id: traderId || rec.trader_id,
    line_id: line ? line.id : rec.line_id,
    org_unit_id: orgUnitId,
    direction: normDirection(call.direction) || rec.direction,
    call_ref: call.call_ref,
    counterparty: (line && line.counterparty) || rec.counterparty,
    trader_match: traderId ? traderMatch : rec.trader_match,
    retention_days: rec.retention_days,
    retention_until: rec.retention_until,
  };
  // retention can be extended (e.g. the call turns out to be on a 7-year desk), never shortened
  const ret = await org.effectiveRetention({
    lineId: after.line_id, orgUnitId: after.org_unit_id, traderId: after.trader_id, start: rec.start_time,
  }, c);
  const until = new Date(new Date(rec.start_time).getTime() + ret.days * 86400000);
  if (until > new Date(rec.retention_until)) { after.retention_days = ret.days; after.retention_until = until; }

  await c.query(
    `UPDATE recordings SET trader_id=$2, line_id=$3, org_unit_id=$4, direction=$5, call_ref=$6, counterparty=$7, trader_match=$8,
       retention_days=$9, retention_until=$10, metadata_status='enriched' WHERE id=$1`,
    [rec.id, after.trader_id, after.line_id, after.org_unit_id, after.direction, after.call_ref, after.counterparty, after.trader_match,
      after.retention_days, after.retention_until],
  );
  await c.query('UPDATE source_calls SET recording_id = $2, match_rule = $3, matched_at = now() WHERE id = $1', [call.id, rec.id, rule]);
  // custom fields mapped to the turret call record (on the WBA integration)
  const cf = customFields.evaluate(await customFields.definitions(call.integration_id, c), ['wba'], { wba: call });
  if (Object.keys(cf.values).length) {
    await c.query('UPDATE recordings SET custom_fields = custom_fields || $2::jsonb WHERE id = $1', [rec.id, JSON.stringify(cf.values)]);
    after.custom_fields = cf.values;
  }
  const json = (o) => JSON.parse(JSON.stringify(o));
  await c.query(
    'INSERT INTO recording_enrichments (recording_id, source_call_id, integration_id, match_rule, before, after) VALUES ($1,$2,$3,$4,$5,$6)',
    [rec.id, call.id, call.integration_id, rule, json(before), json(after)],
  );
  await c.query('SELECT refresh_recording_search($1)', [rec.id]);
  const changed = Object.fromEntries(Object.keys(after).filter((k) => String(before[k]) !== String(after[k])).map((k) => [k, { from: before[k], to: after[k] }]));
  await audit.record({ user: null, action: 'recording.enriched', targetType: 'recording', targetId: rec.uuid,
    details: { rule, callRef: call.call_ref, sourceCallId: call.id, changed } }, c);
}

const REC_COLS = 'id, uuid, start_time, org_unit_id, trader_id, line_id, direction, call_ref, counterparty, trader_match, retention_days, retention_until, sip_call_id, identities, integration_id';

/** The SIPREC integration this WBA feed enriches, or null when it is not assigned. */
async function assignedSiprec(c, wbaId) {
  const { rows: [row] } = await c.query("SELECT metadata_for_id FROM integrations WHERE id = $1 AND type = 'bt_wba'", [wbaId]);
  return row && row.metadata_for_id ? row.metadata_for_id : null;
}

/** A call's metadata arrived or changed: find its recording. @returns rule used, or null */
async function matchCall(sourceCallId) {
  return tx(async (c) => {
    const { rows: [call] } = await c.query('SELECT * FROM source_calls WHERE id = $1 FOR UPDATE', [sourceCallId]);
    if (!call || call.recording_id) return null;
    const siprecId = await assignedSiprec(c, call.integration_id);
    if (!siprecId) return null;
    const notTaken = 'NOT EXISTS (SELECT 1 FROM source_calls s WHERE s.recording_id = r.id)';
    if (call.sip_call_id) {
      const { rows: [rec] } = await c.query(
        `SELECT ${REC_COLS} FROM recordings r WHERE r.sip_call_id = $1 AND r.integration_id = $3 AND r.status = 'archived' AND ${notTaken}
         ORDER BY abs(extract(epoch FROM r.start_time - $2::timestamptz)) LIMIT 1 FOR UPDATE`, [call.sip_call_id, call.start_time, siprecId],
      );
      if (rec) { await enrich(c, call, rec, 'sip_call_id'); return 'sip_call_id'; }
    }
    const ids = callIdentities(call);
    if (!ids.length) return null;
    const conds = ids.map((_, i) => `r.identities @> $${i + 3}::jsonb`).join(' OR ');
    const { rows: [rec] } = await c.query(
      `SELECT ${REC_COLS} FROM recordings r
       WHERE r.status = 'archived' AND r.metadata_status = 'siprec_only' AND r.integration_id = $${ids.length + 3} AND ${notTaken}
         AND r.start_time BETWEEN $1::timestamptz - $2 * interval '1 millisecond' AND $1::timestamptz + $2 * interval '1 millisecond'
         AND (${conds})
       ORDER BY abs(extract(epoch FROM r.start_time - $1::timestamptz)) LIMIT 1 FOR UPDATE`,
      [call.start_time, WINDOW_MS, ...ids.map((x) => JSON.stringify([{ kind: x.kind, value: x.value }])), siprecId],
    );
    if (rec) { await enrich(c, call, rec, `time+${ids.map((x) => x.kind).join('/')}`); return 'time+identity'; }
    return null;
  });
}

/** A recording was archived: find metadata that arrived before it. @returns rule used, or null */
async function matchRecording(recordingId) {
  return tx(async (c) => {
    const { rows: [rec] } = await c.query(`SELECT ${REC_COLS} FROM recordings WHERE id = $1 FOR UPDATE`, [recordingId]);
    if (!rec || rec.status === 'purged' || !rec.integration_id) return null;
    const { rows: [taken] } = await c.query('SELECT 1 FROM source_calls WHERE recording_id = $1', [rec.id]);
    if (taken) return null;
    const wbaOf = "integration_id IN (SELECT id FROM integrations WHERE type = 'bt_wba' AND metadata_for_id = $3)";
    if (rec.sip_call_id) {
      const { rows: [call] } = await c.query(
        `SELECT * FROM source_calls WHERE sip_call_id = $1 AND recording_id IS NULL AND ${wbaOf}
         ORDER BY abs(extract(epoch FROM start_time - $2::timestamptz)) LIMIT 1 FOR UPDATE`,
        [rec.sip_call_id, rec.start_time, rec.integration_id],
      );
      if (call) { await enrich(c, call, rec, 'sip_call_id'); return 'sip_call_id'; }
    }
    const vals = (kind) => (rec.identities || []).filter((x) => x.kind === kind).map((x) => x.value);
    const exts = vals('extension');
    const turrets = vals('turret');
    const logins = vals('login');
    if (!exts.length && !turrets.length && !logins.length) return null;
    const { rows: [call] } = await c.query(
      `SELECT * FROM source_calls WHERE recording_id IS NULL
         AND integration_id IN (SELECT id FROM integrations WHERE type = 'bt_wba' AND metadata_for_id = $6)
         AND start_time BETWEEN $1::timestamptz - $2 * interval '1 millisecond' AND $1::timestamptz + $2 * interval '1 millisecond'
         AND (local_extension = ANY($3::text[]) OR turret = ANY($4::text[]) OR lower(login) = ANY($5::text[]))
       ORDER BY abs(extract(epoch FROM start_time - $1::timestamptz)) LIMIT 1 FOR UPDATE`,
      [rec.start_time, WINDOW_MS, exts, turrets, logins.map((x) => x.toLowerCase()), rec.integration_id],
    );
    if (call) { await enrich(c, call, rec, 'time+identity'); return 'time+identity'; }
    return null;
  });
}

module.exports = { matchCall, matchRecording, WINDOW_MS };
