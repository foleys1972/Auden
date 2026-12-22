'use strict';
/**
 * Estate health: one view across every site, recording group, logger, router and import server — alerts,
 * call quality, node logs, a call trace, and where alerts and logs are forwarded.
 * Mounted at /api/monitoring.
 */
const express = require('express');
const { db } = require('../db');
const { need } = require('../auth');
const audit = require('../services/audit');
const topology = require('../services/topology');
const alerts = require('../services/alerts');
const nodeEvents = require('../services/node-events');
const forwarding = require('../services/forwarding');
const quality = require('../services/quality');
const secrets = require('../services/secrets');
const { wrap, HttpError, actor, id, str } = require('../http');

const VIEW = 'monitoring.view';
const MANAGE = 'monitoring.manage';
const TYPES = ['email', 'teams', 'webhook', 'syslog'];
const SEVERITIES = ['info', 'warning', 'critical'];

/** Settings of each channel type: which are secret (sealed, never sent back) and which are plain. */
const CHANNEL_FIELDS = {
  email: { plain: ['host', 'port', 'secure', 'startTls', 'username', 'from', 'to'], secret: ['password'] },
  teams: { plain: [], secret: ['url'] },
  webhook: { plain: [], secret: ['url', 'signingSecret'] },
  syslog: { plain: ['host', 'port', 'protocol', 'facility', 'verifyTls'], secret: [] },
};

function readChannel(b, type, current = { config: {}, secrets: {} }) {
  const f = CHANNEL_FIELDS[type];
  const config = { ...current.config };
  for (const k of f.plain) if (k in (b.config || {})) config[k] = b.config[k];
  const sec = { ...current.secrets };
  for (const k of f.secret) {
    const v = (b.secrets || {})[k];
    if (typeof v === 'string' && v.trim()) sec[k] = v.trim(); // blank keeps the stored value
    if (v === null) delete sec[k];
  }
  // validation per type
  if (type === 'email') {
    if (!config.host || !/^[A-Za-z0-9.-]+$/.test(config.host)) throw new HttpError(400, 'SMTP server name is required');
    config.port = Number(config.port) || (config.secure ? 465 : 587);
    if (!config.from || !/^[^@\s]+@[^@\s]+$/.test(String(config.from).replace(/^.*<|>$/g, ''))) throw new HttpError(400, 'A valid sender address is required');
    const to = (Array.isArray(config.to) ? config.to : String(config.to || '').split(/[,;\s]+/)).map((x) => x.trim()).filter(Boolean);
    if (!to.length || to.some((x) => !/^[^@\s]+@[^@\s]+$/.test(x))) throw new HttpError(400, 'At least one valid recipient address is required');
    config.to = to.slice(0, 50);
    config.secure = !!config.secure;
  }
  if (type === 'teams' || type === 'webhook') {
    if (!sec.url || !/^https:\/\/\S+$/i.test(sec.url)) throw new HttpError(400, 'An https:// webhook URL is required');
  }
  if (type === 'syslog') {
    if (!config.host || !/^[A-Za-z0-9.:-]+$/.test(config.host)) throw new HttpError(400, 'Syslog server address is required');
    if (!['udp', 'tcp', 'tls'].includes(config.protocol || 'udp')) throw new HttpError(400, 'Protocol must be udp, tcp or tls');
    config.protocol = config.protocol || 'udp';
    config.port = Number(config.port) || (config.protocol === 'tls' ? 6514 : 514);
    config.facility = Math.min(23, Math.max(0, Number(config.facility ?? 16)));
    config.verifyTls = config.verifyTls !== false;
  }
  return { config, sec };
}

function channelOut(c) {
  let flags = {};
  try { flags = Object.fromEntries(Object.keys(c.secrets ? secrets.open(c.secrets) : {}).map((k) => [k, true])); } catch { /* unreadable */ }
  return {
    id: Number(c.id), name: c.name, type: c.type, enabled: c.enabled, config: c.config, secretsSet: flags,
    minSeverity: c.min_severity, sendAlerts: c.send_alerts, sendLogsLevel: c.send_logs_level, sendAudit: c.send_audit,
    lastOkAt: c.last_ok_at, lastError: c.last_error, lastErrorAt: c.last_error_at, failures: c.failures,
  };
}

module.exports = function monitoringRoutes() {
  const r = express.Router();
  r.use(express.json({ limit: '256kb' }));

  /** The single view: every node, group and site with health, load, quality and open alerts. */
  r.get('/overview', need(VIEW), wrap(async (req, res) => {
    const { groups, sources, nodes } = await topology.loadAll();
    const [{ rows: quality }, { rows: [rec] }, { rows: open }, { rows: units }, { rows: errs }] = await Promise.all([
      db().query(
        `SELECT recorder_id, COUNT(*)::int AS total, COUNT(*) FILTER (WHERE quality_flag <> 'ok')::int AS flagged
         FROM recordings WHERE archived_at > now() - interval '1 hour' AND quality_flag IS NOT NULL GROUP BY recorder_id`,
      ),
      db().query(
        `SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE quality_flag IS NOT NULL AND quality_flag <> 'ok')::int AS flagged
         FROM recordings WHERE archived_at > now() - interval '1 hour'`,
      ),
      db().query("SELECT id, rule, severity, title, target_type, target_id, acknowledged_at FROM alerts WHERE status = 'open'"),
      db().query('SELECT id, name, type, parent_id FROM org_units'),
      db().query(`SELECT recorder_id, COUNT(*)::int AS n FROM node_events WHERE level IN ('error', 'fatal') AND at > now() - interval '1 hour' GROUP BY recorder_id`),
    ]);
    const unitName = (uid) => (units.find((u) => String(u.id) === String(uid)) || {}).name || null;
    // an acknowledged alert is still open and still listed, but someone has it in hand: it is not counted and does
    // not colour a node or group (an alert that gets worse loses its acknowledgement: services/alerts.js)
    const waiting = (list) => list.filter((x) => !x.acknowledged_at);
    const alertOut = (x) => ({ id: Number(x.id), severity: x.severity, title: x.title, acknowledged: !!x.acknowledged_at });
    const nodeAlerts = (nid) => open.filter((a) => a.target_type === 'recorder' && String(a.target_id) === String(nid));
    const probe = require('../services/sip-probe');
    const nodeOut = (n) => {
      const st = n.status || {};
      // the console's own SIP check of the node (routers and loggers): a second opinion beside the heartbeat
      const sip = require('../services/node-roles').outboundOnly(n.role) ? null : probe.view(n.id);
      const taking = !!sip && sip.state === 'answering';
      const dead = !!sip && sip.state === 'not_answering';
      const q = quality.find((x) => String(x.recorder_id) === String(n.id));
      const a = nodeAlerts(n.id);
      const online = topology.isOnline(n);
      return {
        id: Number(n.id), name: n.name, role: n.role, enabled: n.enabled, mode: n.mode, online, lastSeenAt: n.last_seen_at,
        site: unitName(n.org_unit_id), groupId: n.group_id ? Number(n.group_id) : null,
        address: st.sipAddress || st.address || null, hostname: st.hostname || null, version: st.version || null,
        activeCalls: Number(st.activeCalls) || 0, limit: n.role === 'logger' ? topology.limit(n) : null,
        spool: Number(st.spoolSessions) || 0, uploadErrors: Number(st.uploadErrors) || 0,
        notPlaced: n.role === 'router' ? Number(st.noLogger) || 0 : null,
        quality: q ? { total: q.total, flagged: q.flagged } : null,
        errorsLastHour: (errs.find((x) => String(x.recorder_id) === String(n.id)) || {}).n || 0,
        alerts: a.map(alertOut),
        sip,
        // red: not reporting and not answering, or reporting but not answering. Amber: not reporting but still answering calls
        health: !n.enabled ? 'disabled' : n.mode !== 'active' ? 'maintenance'
          : (!online && !taking) || dead || waiting(a).some((x) => x.severity === 'critical') ? 'critical' : !online || waiting(a).length ? 'warning' : 'ok',
      };
    };
    const outNodes = nodes.filter((n) => !require('../services/node-roles').retiredAndSilent(n, topology.isOnline(n))).map(nodeOut);
    // routers are the way in: with routers registered and none in service, no group is recording, whatever its loggers say
    const routersAll = outNodes.filter((n) => n.role === 'router' && n.enabled);
    const noRouter = routersAll.length > 0 && !routersAll.some((n) => n.mode === 'active' && (n.online || (n.sip && n.sip.state === 'answering')) && !(n.sip && n.sip.state === 'not_answering'));
    const outGroups = groups.map((g) => {
      const members = outNodes.filter((n) => n.role === 'logger' && n.groupId === Number(g.id) && n.enabled);
      const available = members.filter((n) => n.online && n.mode === 'active');
      const ga = open.filter((a) => a.target_type === 'recording_group' && String(a.target_id) === String(g.id));
      return {
        id: Number(g.id), name: g.name, site: g.org_unit_name, redundancy: g.redundancy, minActive: g.min_active_loggers,
        callsPerLogger: g.max_calls_per_logger,
        sources: sources.filter((s) => String(s.group_id) === String(g.id)).map((s) => s.name),
        loggers: members.length, available: available.length,
        activeCalls: available.reduce((s, n) => s + n.activeCalls, 0), capacity: available.reduce((s, n) => s + (n.limit || 0), 0),
        alerts: ga.map(alertOut),
        noRouter: noRouter && sources.some((s) => String(s.group_id) === String(g.id)),
        health: available.length === 0 || (noRouter && sources.some((s) => String(s.group_id) === String(g.id))) ? 'critical' : waiting(ga).some((x) => x.severity === 'critical') || members.some((n) => n.health === 'critical') ? 'critical'
          : waiting(ga).length || members.some((n) => n.health === 'warning') ? 'warning' : 'ok',
      };
    });
    res.json({
      at: new Date().toISOString(),
      alerts: {
        // counts are of alerts nobody has acknowledged yet
        critical: waiting(open).filter((a) => a.severity === 'critical').length,
        warning: waiting(open).filter((a) => a.severity === 'warning').length,
        info: waiting(open).filter((a) => a.severity === 'info').length,
        unacknowledged: waiting(open).length,
        acknowledged: open.length - waiting(open).length,
      },
      nodes: outNodes,
      groups: outGroups,
      recordingsLastHour: rec,
      processing: await require('../services/processing').stats(),
      database: require('../services/db-health').view(),
      totals: {
        nodes: outNodes.filter((n) => n.enabled).length,
        online: outNodes.filter((n) => n.enabled && n.online).length,
        activeCalls: outNodes.filter((n) => n.role === 'logger').reduce((s, n) => s + n.activeCalls, 0),
        capacity: outGroups.reduce((s, g) => s + g.capacity, 0),
        spool: outNodes.reduce((s, n) => s + n.spool, 0),
      },
    });
  }));

  /** Open alerts nobody has acknowledged yet, for the indicator in the console's top bar. */
  r.get('/summary', need(VIEW), wrap(async (req, res) => {
    const { rows: [c] } = await db().query(
      `SELECT COUNT(*) FILTER (WHERE severity = 'critical' AND acknowledged_at IS NULL)::int AS critical,
         COUNT(*) FILTER (WHERE severity = 'warning' AND acknowledged_at IS NULL)::int AS warning,
         COUNT(*) FILTER (WHERE acknowledged_at IS NULL)::int AS unacknowledged,
         COUNT(*) FILTER (WHERE acknowledged_at IS NOT NULL)::int AS acknowledged FROM alerts WHERE status = 'open'`,
    );
    res.json(c);
  }));

  r.get('/alerts', need(VIEW), wrap(async (req, res) => {
    const status = ['open', 'resolved', 'all'].includes(req.query.status) ? req.query.status : 'open';
    res.json({ alerts: await alerts.list({ status, limit: req.query.limit }) });
  }));

  r.get('/alerts/:id', need(VIEW), wrap(async (req, res) => {
    const aid = id(req.params.id);
    const { rows: [a] } = await db().query('SELECT a.*, u.username AS acknowledged_by_name FROM alerts a LEFT JOIN users u ON u.id = a.acknowledged_by WHERE a.id = $1', [aid]);
    if (!a) throw new HttpError(404, 'Alert not found');
    const { rows: history } = await db().query('SELECT id, at, kind, severity FROM alert_events WHERE alert_id = $1 ORDER BY id', [aid]);
    res.json({ alert: a, history });
  }));

  r.post('/alerts/:id/ack', need(MANAGE), wrap(async (req, res) => {
    const aid = id(req.params.id);
    const note = str((req.body || {}).note, 'note', { max: 500 });
    const a = await alerts.acknowledge(aid, req.user, note);
    if (!a) throw new HttpError(409, 'The alert is not open');
    await audit.record({ ...actor(req), action: 'alert.acknowledged', targetType: 'alert', targetId: aid, details: { title: a.title, note: note || null } });
    res.json({ ok: true });
  }));

  r.get('/events', need(VIEW), wrap(async (req, res) => {
    res.json({ events: await nodeEvents.search(req.query) });
  }));

  /** Everything known about one call: recordings, quality, the node log entries that mention it. */
  r.get('/trace', need(VIEW), wrap(async (req, res) => {
    const q = String(req.query.callId || '').trim();
    if (q.length < 3) throw new HttpError(400, 'Enter at least 3 characters of a Call-ID, session or recording id');
    const { rows: recs } = await db().query(
      `SELECT r.id, r.uuid, r.start_time, r.end_time, r.duration_ms, r.local_party, r.remote_party, r.channel, r.sip_call_id,
         r.end_reason, r.quality_flag, r.quality, rc.name AS recorder_name, s.session_key
       FROM recordings r LEFT JOIN recorders rc ON rc.id = r.recorder_id
       LEFT JOIN ingest_sessions s ON s.recording_id = r.id
       WHERE r.sip_call_id = $1 OR s.session_key = $1 OR r.uuid::text = $1 OR r.id::text = $1
         OR r.sip_call_id LIKE $2 OR r.call_ref = $1
       ORDER BY r.start_time DESC LIMIT 20`, [q, `%${q}%`],
    );
    const keys = [q, ...recs.map((x) => x.session_key).filter(Boolean), ...recs.map((x) => x.sip_call_id).filter(Boolean)];
    const { rows: events } = await db().query(
      `SELECT id, at, node_name, role, level, message, call_id, session_key, details FROM node_events
       WHERE call_id = ANY($1) OR session_key = ANY($1) OR call_id LIKE $2 ORDER BY at, id LIMIT 500`, [keys, `%${q}%`],
    );
    const { nodes } = await topology.loadAll();
    const live = [];
    for (const n of nodes) for (const c of ((n.status || {}).liveCalls || [])) if (String(c.key).includes(q)) live.push({ node: n.name, ...c });
    for (const r of recs) {
      r.quality_reason = quality.explain(r.quality);
      r.end_reason_text = quality.ended(r.end_reason);
    }
    res.json({ query: q, recordings: recs, events, live });
  }));

  /* ---------------------------------------------------------------- forwarding channels */

  r.get('/channels', need(VIEW), wrap(async (req, res) => {
    const { rows } = await db().query('SELECT * FROM alert_channels ORDER BY name');
    res.json({ channels: rows.map(channelOut) });
  }));

  const readCommon = (b, partial) => {
    const out = {};
    if (!partial || 'name' in b) out.name = str(b.name, 'name', { required: true, max: 100 });
    if (!partial || 'minSeverity' in b) {
      if (!SEVERITIES.includes(b.minSeverity || 'warning')) throw new HttpError(400, 'minSeverity must be info, warning or critical');
      out.min_severity = b.minSeverity || 'warning';
    }
    if (!partial || 'enabled' in b) out.enabled = b.enabled !== false;
    if (!partial || 'sendAlerts' in b) out.send_alerts = b.sendAlerts !== false;
    if (!partial || 'sendLogsLevel' in b) {
      const v = b.sendLogsLevel || null;
      if (v && !['info', 'warn', 'error'].includes(v)) throw new HttpError(400, 'sendLogsLevel must be info, warn, error or empty');
      out.send_logs_level = v;
    }
    if (!partial || 'sendAudit' in b) out.send_audit = !!b.sendAudit;
    return out;
  };

  r.post('/channels', need(MANAGE), wrap(async (req, res) => {
    const b = req.body || {};
    if (!TYPES.includes(b.type)) throw new HttpError(400, `type must be one of ${TYPES.join(', ')}`);
    const common = readCommon(b, false);
    if (['email', 'teams'].includes(b.type) && (common.send_logs_level || common.send_audit)) throw new HttpError(400, 'Email and Teams channels carry alerts only. Use a webhook or syslog channel for logs and audit.');
    const { config, sec } = readChannel(b, b.type);
    // start at the end of each stream: a new channel does not replay history
    const { rows: [cur] } = await db().query(
      `SELECT COALESCE((SELECT max(id) FROM alert_events), 0) AS a, COALESCE((SELECT max(id) FROM node_events), 0) AS l, COALESCE((SELECT max(id) FROM audit_log), 0) AS u`,
    );
    const { rows: [c] } = await db().query(
      `INSERT INTO alert_channels (name, type, enabled, config, secrets, min_severity, send_alerts, send_logs_level, send_audit, alert_cursor, log_cursor, audit_cursor)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
      [common.name, b.type, common.enabled, config, Object.keys(sec).length ? secrets.seal(sec) : null, common.min_severity, common.send_alerts,
        common.send_logs_level, common.send_audit, cur.a, cur.l, cur.u],
    ).catch((err) => { if (err.code === '23505') throw new HttpError(409, 'A channel with that name already exists'); throw err; });
    await audit.record({ ...actor(req), action: 'alert-channel.created', targetType: 'alert_channel', targetId: c.id, details: { name: c.name, type: c.type, config, secrets: Object.keys(sec) } });
    res.status(201).json(channelOut(c));
  }));

  r.patch('/channels/:id', need(MANAGE), wrap(async (req, res) => {
    const cid = id(req.params.id);
    const { rows: [cur] } = await db().query('SELECT * FROM alert_channels WHERE id = $1', [cid]);
    if (!cur) throw new HttpError(404, 'Channel not found');
    const b = req.body || {};
    const common = readCommon(b, true);
    const curSec = cur.secrets ? secrets.open(cur.secrets) : {};
    const { config, sec } = readChannel(b, cur.type, { config: cur.config, secrets: curSec });
    if (['email', 'teams'].includes(cur.type) && (common.send_logs_level || common.send_audit)) throw new HttpError(400, 'Email and Teams channels carry alerts only.');
    const next = { ...common, config, secrets: Object.keys(sec).length ? secrets.seal(sec) : null };
    const keys = Object.keys(next);
    const { rows: [c] } = await db().query(
      `UPDATE alert_channels SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')}, updated_at = now(), failures = 0 WHERE id = $1 RETURNING *`,
      [cid, ...keys.map((k) => next[k])],
    );
    await audit.record({ ...actor(req), action: 'alert-channel.updated', targetType: 'alert_channel', targetId: cid, details: { name: c.name, changed: Object.keys(common), config, secretsChanged: Object.keys((b.secrets || {})).filter((k) => (b.secrets || {})[k]) } });
    res.json(channelOut(c));
  }));

  r.delete('/channels/:id', need(MANAGE), wrap(async (req, res) => {
    const cid = id(req.params.id);
    const { rows: [c] } = await db().query('DELETE FROM alert_channels WHERE id = $1 RETURNING name, type', [cid]);
    if (!c) throw new HttpError(404, 'Channel not found');
    await audit.record({ ...actor(req), action: 'alert-channel.deleted', targetType: 'alert_channel', targetId: cid, details: c });
    res.json({ ok: true });
  }));

  r.post('/channels/:id/test', need(MANAGE), wrap(async (req, res) => {
    const cid = id(req.params.id);
    const { rows: [c] } = await db().query('SELECT * FROM alert_channels WHERE id = $1', [cid]);
    if (!c) throw new HttpError(404, 'Channel not found');
    try {
      await forwarding.test(c);
      res.json({ ok: true });
    } catch (err) {
      throw new HttpError(502, `The test message could not be delivered: ${err.message}`);
    }
  }));

  return r;
};
