'use strict';
/**
 * Call events from metadata connectors. Each raw event is stored once, rolled up into one
 * source_calls row per call_ref, then correlated with recordings.
 *
 * WBA ADAPTER — ASSUMED MESSAGE SHAPE (until BT's API documentation is available):
 *   { "type": "event", "category": "calls", "id": "<event id>", "time": "<ISO>",
 *     "data": { "call_ref", "sip_call_id", "login", "turret", "local_extension", "remote_extension",
 *               "call_direction", "state" } }
 * Only normalizeWba() needs changing if the real format differs.
 */
const { tx } = require('../db');
const correlation = require('./correlation');

const ENDED = /idle|disconnect|released|cleared|ended|hangup|terminated|on_?hook/i;

function normalizeWba(msg) {
  const d = msg.data || msg;
  const time = new Date(msg.time || d.time || Date.now());
  const callRef = d.call_ref != null ? String(d.call_ref) : null;
  return {
    sourceId: String(msg.id || d.event_id || `${callRef}|${d.state}|${time.toISOString()}`),
    time: Number.isNaN(time.getTime()) ? new Date() : time,
    callRef,
    sipCallId: d.sip_call_id ? String(d.sip_call_id) : null,
    login: d.login ? String(d.login) : null,
    turret: d.turret ? String(d.turret) : null,
    localExtension: d.local_extension ? String(d.local_extension) : null,
    remoteExtension: d.remote_extension ? String(d.remote_extension) : null,
    direction: d.call_direction ? String(d.call_direction) : null,
    state: d.state ? String(d.state) : null,
  };
}

/**
 * @returns {{duplicate:boolean, sourceCallId?:number, matched?:string|null}}
 */
async function ingestEvent(integrationId, msg) {
  const e = normalizeWba(msg);
  if (!e.callRef) return { duplicate: false, ignored: 'no call_ref' };
  const out = await tx(async (c) => {
    const { rows: ins } = await c.query(
      `INSERT INTO call_events (integration_id, source_event_id, event_time, call_ref, sip_call_id, state, raw)
       VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (integration_id, source_event_id) DO NOTHING RETURNING id`,
      [integrationId, e.sourceId, e.time.toISOString(), e.callRef, e.sipCallId, e.state, msg],
    );
    if (!ins.length) return { duplicate: true };
    const ended = e.state && ENDED.test(e.state);
    const { rows: [sc] } = await c.query(
      `INSERT INTO source_calls (integration_id, call_ref, sip_call_id, login, turret, local_extension, remote_extension, direction,
         last_state, states, start_time, end_time)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT (integration_id, call_ref) DO UPDATE SET
         sip_call_id = COALESCE(source_calls.sip_call_id, EXCLUDED.sip_call_id),
         login = COALESCE(EXCLUDED.login, source_calls.login),
         turret = COALESCE(EXCLUDED.turret, source_calls.turret),
         local_extension = COALESCE(EXCLUDED.local_extension, source_calls.local_extension),
         remote_extension = COALESCE(EXCLUDED.remote_extension, source_calls.remote_extension),
         direction = COALESCE(EXCLUDED.direction, source_calls.direction),
         last_state = CASE WHEN EXCLUDED.start_time >= source_calls.start_time THEN COALESCE(EXCLUDED.last_state, source_calls.last_state) ELSE source_calls.last_state END,
         states = source_calls.states || EXCLUDED.states,
         start_time = LEAST(source_calls.start_time, EXCLUDED.start_time),
         end_time = COALESCE(GREATEST(source_calls.end_time, EXCLUDED.end_time), source_calls.end_time, EXCLUDED.end_time),
         updated_at = now()
       RETURNING id, recording_id`,
      [integrationId, e.callRef, e.sipCallId, e.login, e.turret, e.localExtension, e.remoteExtension, e.direction,
        e.state, JSON.stringify([{ at: e.time.toISOString(), state: e.state }]), e.time.toISOString(), ended ? e.time.toISOString() : null],
    );
    await c.query('UPDATE integrations SET cursor_at = GREATEST(COALESCE(cursor_at, $2::timestamptz), $2::timestamptz), last_seen_at = now() WHERE id = $1',
      [integrationId, e.time.toISOString()]);
    return { duplicate: false, sourceCallId: sc.id, alreadyMatched: !!sc.recording_id };
  });
  if (!out.duplicate && out.sourceCallId && !out.alreadyMatched) out.matched = await correlation.matchCall(out.sourceCallId);
  return out;
}

module.exports = { ingestEvent, normalizeWba, ENDED };
