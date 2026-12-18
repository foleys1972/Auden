'use strict';
const { db } = require('../db');
const topology = require('./topology');
const types = require('./integration-types');
const sipProbe = require('./sip-probe');

async function evaluate(recorderId, c = db()) {
  const { rows: [recorder] } = await c.query(
    `SELECT r.*, g.max_calls_per_logger AS group_max_calls
     FROM recorders r LEFT JOIN recording_groups g ON g.id = r.group_id
     WHERE r.id = $1 AND r.role = 'logger'`, [recorderId],
  );
  if (!recorder) return { safe: false, reason: 'Logger not found' };

  const impact = await topology.impact(recorder.id, 'draining', { moveCalls: true });
  if (!impact || impact.blocking) return { safe: false, reason: (impact && impact.warnings || []).join(' ') || 'Logger cannot be drained safely' };
  const targetCapacity = topology.limit(recorder);
  if (!Number.isFinite(targetCapacity) || targetCapacity <= 0 ||
      impact.capacityAfter == null || impact.capacityAfter < targetCapacity) {
    return {
      safe: false,
      reason: `Remaining loggers need at least ${Number.isFinite(targetCapacity) ? targetCapacity : "the logger's full"} free call slots`,
    };
  }

  const { rows: sources } = await c.query(
    `SELECT i.id, i.name, i.type FROM recording_group_sources s
     JOIN integrations i ON i.id = s.integration_id
     WHERE s.group_id = $1 AND i.retired_at IS NULL`, [recorder.group_id],
  );
  for (const source of sources) {
    if (!types.viaRouter(source.type) && source.type !== 'bt_vrcommand') continue;
    const routers = await topology.routersFor(source.id, c);
    if (!routers.some((router) => router.enabled && router.mode === 'active' &&
        (router.online || sipProbe.answering(router.id)) && !sipProbe.failing(router.id))) {
      return { safe: false, reason: `No healthy router remains for ${source.name}` };
    }
  }
  return { safe: true, targetCapacity, capacityAfter: impact.capacityAfter };
}

module.exports = { evaluate };
