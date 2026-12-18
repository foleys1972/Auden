'use strict';
/**
 * Forwards alerts, node logs and the audit trail to the outside world.
 *
 * Each channel keeps its own position in three streams (alert_events, node_events, audit_log), so nothing is
 * lost while a destination is down: the channel backs off and resumes from where it stopped. A new channel
 * starts at the current end of each stream, so it does not replay history.
 *
 *   email    alerts, through an SMTP server (nodemailer)
 *   teams    alerts, as Adaptive Cards to a Teams Workflows (or incoming) webhook URL
 *   webhook  alerts, and optionally logs and audit, as signed JSON (X-SIPRec-Signature: sha256=HMAC)
 *   syslog   alerts, logs and audit as RFC 5424 messages over UDP, TCP or TLS, for a SIEM
 */
const crypto = require('crypto');
const dgram = require('dgram');
const net = require('net');
const os = require('os');
const tls = require('tls');
const { db } = require('../db');
const secrets = require('./secrets');
const settings = require('./settings');

const SEV = { info: 1, warning: 2, critical: 3 };
const LOG_RANK = { debug: 0, info: 1, warn: 2, error: 3, fatal: 4 };
const BATCH = { alerts: 50, logs: 500, audit: 500 };
const nextTry = new Map(); // channel id -> time before which it is not retried

/* ------------------------------------------------------------------ formatting */

function alertText(e) {
  const p = e.payload;
  const verb = { opened: 'NEW', escalated: 'ESCALATED', reminder: 'STILL OPEN', resolved: 'RESOLVED', acknowledged: 'ACKNOWLEDGED' }[e.kind] || e.kind;
  return {
    subject: `[${p.severity.toUpperCase()}] ${verb}: ${p.title}`,
    body: [
      `${verb}: ${p.title}`,
      p.detail || '',
      '',
      `Severity: ${p.severity}`,
      `Target: ${p.target && p.target.name ? `${p.target.name} (${p.target.type})` : '-'}`,
      `First seen: ${p.firstAt}`,
      e.kind === 'resolved' ? `Resolved: ${p.resolvedAt || e.at}` : `Last seen: ${p.lastAt}`,
      e.kind === 'acknowledged' && p.data ? `Acknowledged by ${p.data.acknowledgedBy}${p.data.note ? `: ${p.data.note}` : ''}` : '',
      `Rule: ${p.rule} · alert #${p.id}`,
    ].filter((l) => l !== null).join('\n'),
  };
}

function teamsCard(events, site) {
  const color = { critical: 'Attention', warning: 'Warning', info: 'Accent' };
  const body = [{ type: 'TextBlock', text: `${site} · voice recording`, weight: 'Bolder', size: 'Small', isSubtle: true }];
  for (const e of events) {
    const t = alertText(e);
    body.push(
      { type: 'TextBlock', text: t.subject, weight: 'Bolder', wrap: true, color: e.kind === 'resolved' ? 'Good' : color[e.payload.severity] || 'Default' },
      { type: 'TextBlock', text: e.payload.detail || '', wrap: true, spacing: 'Small' },
      { type: 'FactSet', facts: [
        { title: 'Target', value: (e.payload.target && e.payload.target.name) || '-' },
        { title: 'First seen', value: String(e.payload.firstAt) },
        { title: 'Alert', value: `#${e.payload.id} · ${e.payload.rule}` },
      ] },
    );
  }
  return {
    type: 'message',
    attachments: [{
      contentType: 'application/vnd.microsoft.card.adaptive',
      content: { $schema: 'http://adaptivecards.io/schemas/adaptive-card.json', type: 'AdaptiveCard', version: '1.4', body },
    }],
  };
}

/** RFC 5424 line. facility: 16 = local0. severity: syslog numbers (2 crit, 3 err, 4 warning, 5 notice, 6 info). */
function syslogLine({ facility, severity, at, app, msgId, sd, msg }) {
  const pri = facility * 8 + severity;
  const host = os.hostname().replace(/\s/g, '-').slice(0, 255);
  const esc = (v) => String(v).replace(/[\\"\]]/g, (c) => `\\${c}`);
  const sdText = sd && Object.keys(sd).length
    ? `[siprec@32473 ${Object.entries(sd).filter(([, v]) => v != null && v !== '').map(([k, v]) => `${k}="${esc(v)}"`).join(' ')}]`
    : '-';
  return `<${pri}>1 ${new Date(at).toISOString()} ${host} ${app} ${process.pid} ${msgId} ${sdText} ${msg}`;
}

/* ------------------------------------------------------------------ senders */

async function postJson(url, body, headers = {}) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
}

async function sendEmail(ch, sec, events) {
  const nodemailer = require('nodemailer');
  const c = ch.config;
  const transport = nodemailer.createTransport({
    host: c.host, port: Number(c.port) || 587, secure: !!c.secure, requireTLS: !c.secure && c.startTls !== false,
    auth: c.username ? { user: c.username, pass: sec.password || '' } : undefined,
    connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 30000,
  });
  const texts = events.map(alertText);
  const subject = texts.length === 1 ? texts[0].subject : `[${worst(events).toUpperCase()}] ${texts.length} alert updates`;
  await transport.sendMail({ from: c.from, to: c.to, subject, text: texts.map((t) => t.body).join('\n\n----------\n\n') });
}

const worst = (events) => events.reduce((w, e) => (SEV[e.payload.severity] > SEV[w] ? e.payload.severity : w), 'info');

async function sendTeams(ch, sec, events, site) {
  if (!sec.url) throw new Error('no webhook URL set');
  for (let i = 0; i < events.length; i += 10) await postJson(sec.url, JSON.stringify(teamsCard(events.slice(i, i + 10), site)));
}

async function sendWebhook(ch, sec, type, items, site) {
  if (!sec.url) throw new Error('no webhook URL set');
  const body = JSON.stringify({ source: 'siprec-console', site, host: os.hostname(), type, sentAt: new Date().toISOString(), items });
  const headers = {};
  if (sec.signingSecret) headers['X-SIPRec-Signature'] = `sha256=${crypto.createHmac('sha256', sec.signingSecret).update(body).digest('hex')}`;
  await postJson(sec.url, body, headers);
}

/** Sends lines to a syslog collector; resolves when all are written (UDP: sent). */
function sendSyslog(ch, lines) {
  const c = ch.config;
  const port = Number(c.port) || (c.protocol === 'tls' ? 6514 : 514);
  if (c.protocol === 'udp' || !c.protocol) {
    return new Promise((resolve, reject) => {
      const sock = dgram.createSocket(net.isIPv6(c.host) ? 'udp6' : 'udp4');
      let i = 0;
      const next = () => {
        if (i >= lines.length) { sock.close(); resolve(); return; }
        const buf = Buffer.from(lines[i++].slice(0, 8000));
        sock.send(buf, port, c.host, (err) => (err ? (sock.close(), reject(err)) : next()));
      };
      next();
    });
  }
  return new Promise((resolve, reject) => {
    const opts = { host: c.host, port, timeout: 15000 };
    const sock = c.protocol === 'tls'
      ? tls.connect({ ...opts, servername: net.isIP(c.host) ? undefined : c.host, rejectUnauthorized: c.verifyTls !== false })
      : net.connect(opts);
    const fail = (err) => { sock.destroy(); reject(err); };
    sock.once('error', fail);
    sock.once('timeout', () => fail(new Error('syslog connection timed out')));
    sock.once(c.protocol === 'tls' ? 'secureConnect' : 'connect', () => {
      // RFC 6587 octet counting
      const data = lines.map((l) => { const b = Buffer.from(l); return Buffer.concat([Buffer.from(`${b.length} `), b]); });
      sock.end(Buffer.concat(data), () => resolve());
    });
  });
}

/* ------------------------------------------------------------------ the three streams */

const SYS_ALERT = { critical: 2, warning: 4, info: 6 };
const SYS_LOG = { fatal: 2, error: 3, warn: 4, info: 6, debug: 7 };

async function deliverAlerts(ch, sec, site) {
  const { rows } = await db().query('SELECT * FROM alert_events WHERE id > $1 ORDER BY id LIMIT $2', [ch.alert_cursor, BATCH.alerts]);
  if (!rows.length) return 0;
  // a resolution goes wherever the opening went: compare the alert's highest severity, not the current one
  const send = rows.filter((e) => SEV[e.payload.severity] >= SEV[ch.min_severity] || (e.kind === 'resolved' && SEV[e.severity] >= SEV[ch.min_severity]));
  if (send.length) {
    if (ch.type === 'email') await sendEmail(ch, sec, send);
    else if (ch.type === 'teams') await sendTeams(ch, sec, send, site);
    else if (ch.type === 'webhook') await sendWebhook(ch, sec, 'alerts', send.map((e) => ({ eventId: Number(e.id), kind: e.kind, at: e.at, alert: e.payload })), site);
    else if (ch.type === 'syslog') {
      await sendSyslog(ch, send.map((e) => syslogLine({
        facility: Number(ch.config.facility) || 16, severity: e.kind === 'resolved' ? 5 : SYS_ALERT[e.payload.severity] || 4, at: e.at,
        app: 'siprec-alert', msgId: e.kind.toUpperCase(),
        sd: { alertId: e.payload.id, rule: e.payload.rule, severity: e.payload.severity, target: e.payload.target && e.payload.target.name },
        msg: `${alertText(e).subject} ${JSON.stringify({ detail: e.payload.detail, data: e.payload.data })}`,
      })));
    }
  }
  await db().query('UPDATE alert_channels SET alert_cursor = $2 WHERE id = $1', [ch.id, rows[rows.length - 1].id]);
  return send.length;
}

async function deliverLogs(ch, sec, site) {
  if (!ch.send_logs_level || !['webhook', 'syslog'].includes(ch.type)) return 0;
  const { rows } = await db().query('SELECT * FROM node_events WHERE id > $1 ORDER BY id LIMIT $2', [ch.log_cursor, BATCH.logs]);
  if (!rows.length) return 0;
  const min = LOG_RANK[ch.send_logs_level === 'warn' ? 'warn' : ch.send_logs_level];
  const send = rows.filter((e) => LOG_RANK[e.level] >= min);
  if (send.length) {
    if (ch.type === 'webhook') {
      await sendWebhook(ch, sec, 'logs', send.map((e) => ({ id: Number(e.id), at: e.at, node: e.node_name, role: e.role, level: e.level, message: e.message, callId: e.call_id, session: e.session_key, details: e.details })), site);
    } else {
      await sendSyslog(ch, send.map((e) => syslogLine({
        facility: Number(ch.config.facility) || 16, severity: SYS_LOG[e.level] || 6, at: e.at, app: 'siprec-node', msgId: (e.role || 'node').toUpperCase(),
        sd: { node: e.node_name, role: e.role, level: e.level, callId: e.call_id, session: e.session_key },
        msg: `${e.message} ${JSON.stringify(e.details)}`,
      })));
    }
  }
  await db().query('UPDATE alert_channels SET log_cursor = $2 WHERE id = $1', [ch.id, rows[rows.length - 1].id]);
  return send.length;
}

async function deliverAudit(ch, sec, site) {
  if (!ch.send_audit || !['webhook', 'syslog'].includes(ch.type)) return 0;
  const { rows } = await db().query('SELECT id, at, username, ip, action, target_type, target_id, details, hash FROM audit_log WHERE id > $1 ORDER BY id LIMIT $2', [ch.audit_cursor, BATCH.audit]);
  if (!rows.length) return 0;
  if (ch.type === 'webhook') {
    await sendWebhook(ch, sec, 'audit', rows.map((a) => ({ ...a, id: Number(a.id) })), site);
  } else {
    await sendSyslog(ch, rows.map((a) => syslogLine({
      facility: Number(ch.config.facility) || 16, severity: 5, at: a.at, app: 'siprec-audit', msgId: 'AUDIT',
      sd: { auditId: a.id, user: a.username, action: a.action, target: a.target_type ? `${a.target_type}:${a.target_id || ''}` : null, hash: a.hash },
      msg: `${a.username} ${a.action} ${JSON.stringify(a.details)}`,
    })));
  }
  await db().query('UPDATE alert_channels SET audit_cursor = $2 WHERE id = $1', [ch.id, rows[rows.length - 1].id]);
  return rows.length;
}

/* ------------------------------------------------------------------ loop */

function unseal(ch) {
  try { return ch.secrets ? secrets.open(ch.secrets) : {}; } catch { return {}; }
}

/** One pass over one channel. Errors are recorded on the channel; the cursors stay where they were. */
async function runChannel(ch, site) {
  const sec = unseal(ch);
  try {
    let sent = 0;
    if (ch.send_alerts) sent += await deliverAlerts(ch, sec, site);
    sent += await deliverLogs(ch, sec, site);
    sent += await deliverAudit(ch, sec, site);
    if (ch.failures || sent) await db().query('UPDATE alert_channels SET last_ok_at = now(), failures = 0, last_error = NULL WHERE id = $1', [ch.id]);
    nextTry.delete(String(ch.id));
    return { ok: true, sent };
  } catch (err) {
    const failures = (ch.failures || 0) + 1;
    await db().query('UPDATE alert_channels SET failures = $2, last_error = $3, last_error_at = now() WHERE id = $1', [ch.id, failures, String(err.message).slice(0, 500)]);
    nextTry.set(String(ch.id), Date.now() + Math.min(300000, 5000 * 2 ** Math.min(failures, 6)));
    return { ok: false, error: err.message };
  }
}

async function runAll() {
  const site = (await settings.get('general')).siteName;
  const { rows } = await db().query('SELECT * FROM alert_channels WHERE enabled ORDER BY id');
  for (const ch of rows) {
    if ((nextTry.get(String(ch.id)) || 0) > Date.now()) continue;
    // keep going while a stream has a backlog, a few batches per pass
    for (let i = 0; i < 5; i++) {
      const r = await runChannel(ch, site);
      if (!r.ok || !r.sent) break;
      const { rows: [fresh] } = await db().query('SELECT * FROM alert_channels WHERE id = $1', [ch.id]);
      Object.assign(ch, fresh);
    }
  }
}

/** Sends one test alert through a channel, without touching its cursors. */
async function test(ch) {
  const site = (await settings.get('general')).siteName;
  const sec = unseal(ch);
  const now = new Date().toISOString();
  const e = {
    id: 0, kind: 'opened', at: now, severity: 'info',
    payload: { id: 0, rule: 'test', severity: 'info', status: 'open', title: `Test alert from ${site}`, detail: 'If you can read this, alert forwarding to this channel works.', target: { type: 'alert_channel', id: ch.id, name: ch.name }, data: {}, firstAt: now, lastAt: now },
  };
  if (ch.type === 'email') await sendEmail(ch, sec, [e]);
  else if (ch.type === 'teams') await sendTeams(ch, sec, [e], site);
  else if (ch.type === 'webhook') await sendWebhook(ch, sec, 'test', [{ eventId: 0, kind: 'test', at: now, alert: e.payload }], site);
  else if (ch.type === 'syslog') {
    await sendSyslog(ch, [syslogLine({ facility: Number(ch.config.facility) || 16, severity: 6, at: now, app: 'siprec-alert', msgId: 'TEST', sd: { alertId: 0, rule: 'test' }, msg: e.payload.title })]);
  }
}

function start(log) {
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try { await runAll(); } catch (err) { log.error({ err: err.message }, 'alert forwarding pass failed'); } finally { busy = false; }
  }, 5000);
}

module.exports = { start, runAll, runChannel, test, syslogLine, teamsCard, alertText };
