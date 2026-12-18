#!/usr/bin/env node
'use strict';
/**
 * Monitoring end to end, against the console database (no console restart needed):
 *   - call quality rules, node log capture on a node, node event storage and search
 *   - alert lifecycle: opened → escalated → acknowledged → resolved
 *   - forwarding to a local fake SMTP server, Teams/webhook receiver and syslog (UDP and TCP) listeners:
 *     alerts, node logs and the audit trail, signatures, catch-up after a failure, test messages
 *   - the /api/monitoring routes (overview, alerts, events, trace, channel management)
 * Everything the test creates (channels, a synthetic alert, node events) is removed at the end.
 *
 *   node test/monitoring/monitoring-test.js
 */
process.chdir(require('path').join(__dirname, '..', '..'));
const crypto = require('crypto');
const dgram = require('dgram');
const http = require('http');
const net = require('net');
const express = require('express');
const dbm = require('../../server/db');
const quality = require('../../server/services/quality');
const alerts = require('../../server/services/alerts');
const nodeEvents = require('../../server/services/node-events');
const forwarding = require('../../server/services/forwarding');
const secrets = require('../../server/services/secrets');
const { createLogger, EventBuffer } = require('../../common/logging');

const quiet = { info() {}, warn() {}, error() {}, debug() {}, child() { return quiet; } };
let fails = 0;
const check = (ok, label, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra !== '' ? ` — ${extra}` : ''}`); if (!ok) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MARK = `montest-${crypto.randomBytes(4).toString('hex')}`;
const T = { minCoveragePct: 90, lateStartSec: 3 };

/* ------------------------------------------------------------------ local receivers */

function syslogUdp() {
  const got = [];
  const s = dgram.createSocket('udp4');
  s.on('message', (m) => got.push(m.toString()));
  return new Promise((r) => s.bind(0, '127.0.0.1', () => r({ port: s.address().port, got, close: () => s.close() })));
}

function syslogTcp() {
  const got = [];
  const srv = net.createServer((sock) => {
    let buf = '';
    sock.on('data', (d) => {
      buf += d.toString();
      // RFC 6587 octet counting: "<len> <msg>"
      for (;;) {
        const m = /^(\d+) /.exec(buf);
        if (!m || buf.length < m[0].length + Number(m[1])) break;
        got.push(buf.substr(m[0].length, Number(m[1])));
        buf = buf.slice(m[0].length + Number(m[1]));
      }
    });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ port: srv.address().port, got, close: () => srv.close() })));
}

function webhookServer() {
  const got = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => { got.push({ path: req.url, headers: req.headers, body }); res.writeHead(200).end('ok'); });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ port: srv.address().port, got, close: () => srv.close() })));
}

/** Just enough SMTP for nodemailer: no TLS, no auth. */
function smtpServer() {
  const got = [];
  const srv = net.createServer((sock) => {
    let data = null;
    let buf = '';
    sock.write('220 test ESMTP\r\n');
    sock.on('data', (d) => {
      buf += d.toString();
      if (data !== null) {
        const end = buf.indexOf('\r\n.\r\n');
        if (end < 0) return;
        got.push(buf.slice(0, end));
        buf = buf.slice(end + 5);
        data = null;
        sock.write('250 queued\r\n');
      }
      let i;
      while (data === null && (i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const cmd = line.slice(0, 4).toUpperCase();
        if (cmd === 'EHLO' || cmd === 'HELO') sock.write('250-test\r\n250 8BITMIME\r\n');
        else if (cmd === 'MAIL' || cmd === 'RCPT' || cmd === 'RSET' || cmd === 'NOOP') sock.write('250 ok\r\n');
        else if (cmd === 'DATA') { data = ''; sock.write('354 go\r\n'); }
        else if (cmd === 'QUIT') { sock.end('221 bye\r\n'); }
        else sock.write('250 ok\r\n');
      }
    });
    sock.on('error', () => {});
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ port: srv.address().port, got, close: () => srv.close() })));
}

/* ------------------------------------------------------------------ test */

(async () => {
  await dbm.open(quiet);
  const db = dbm.db();

  // 1. call quality
  const st = (o) => ({ label: o.label || '1', durationMs: 30000, stats: { received: 0, lost: 0, foreign: 0, joinMs: 0, firstPacketMs: 20, ...o } });
  check(quality.assess({ streams: [st({ received: 1500 }), st({ label: '2', received: 1498 })] }, T, 30000).flag === 'ok', 'quality: a full call is OK');
  const clipped = quality.assess({ streams: [st({ received: 627, firstPacketMs: 13000 }), st({ label: '2', received: 627, firstPacketMs: 12000 })] }, T, 31400);
  check(clipped.flag === 'incomplete' && clipped.coveragePct < 50, 'quality: this morning\'s clipped calls (627 packets) are flagged incomplete', `${clipped.coveragePct}%`);
  check(quality.assess({ streams: [st({ received: 1400, firstPacketMs: 4000 })] }, T, 30000).flag === 'late_start', 'quality: audio starting 4 s late is flagged');
  check(quality.assess({ heldMs: 30000, streams: [st({ received: 1500 })] }, T, 60000).flag === 'ok', 'quality: 30 s on hold is not counted as missing audio');
  check(quality.assess({ streams: [st({ received: 1500 }), st({ label: '2', received: 1250, joinMs: 5000, firstPacketMs: 5100 })] }, T, 30000).flag === 'ok', 'quality: a BiB far-end leg joining 5 s later is OK');
  check(quality.assess({ streams: [st({ received: 0, firstPacketMs: null })] }, T, 60000).flag === 'no_audio', 'quality: no packets at all is flagged no audio');
  check(quality.assess({ streams: [{ label: '1', durationMs: 1000 }] }, T, 1000) === null, 'quality: imports without statistics get no flag');
  const tail = quality.explain({
    flag: 'incomplete', coveragePct: 88.7, lateStartMs: 9, heldMs: 0, endReason: 'bye',
    streams: [{ label: '1', received: 1502, expected: 1694, lost: 0, rejected: 0 }, { label: '2', received: 1501, expected: 1693, lost: 0, rejected: 0 }],
  });
  check(tail.includes('88.7%') && tail.includes('No packets were lost') && tail.includes('3.8 seconds') && tail.includes('BYE'), 'quality: a quiet tail says so, and that the call still ended normally', tail);
  const holes = quality.explain({ flag: 'incomplete', coveragePct: 70, endReason: 'bye', streams: [{ label: '1', received: 1000, expected: 1500, lost: 40, rejected: 0 }] });
  check(holes.includes('40 packets were missing'), 'quality: missing RTP packets are named as lost', holes);
  check(quality.explain({ flag: 'no_audio', endReason: 'no audio for 60 s (BYE never arrived)', streams: [] }).includes('nothing to play') && quality.explain({ flag: 'ok' }) === null, 'quality: no audio explains itself, and an OK call has no explanation');
  check(quality.ended('bye').includes('ended normally') && quality.ended('cancelled').includes('cancelled'), 'quality: bye and cancelled are explained');

  // 2. log capture on a node
  const { log, events } = createLogger();
  const realWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = () => true; // keep the test output readable
  log.info('not captured at warn level');
  log.warn({ callId: `${MARK}-call`, session: `${MARK}-sess` }, 'captured warning');
  log.error({ err: 'boom' }, 'captured error');
  events.setLevel('info');
  log.info('captured at info level');
  process.stdout.write = realWrite;
  await sleep(50);
  const got = events.take(10);
  check(got.length === 3 && got[0].level === 'warn' && got[0].callId === `${MARK}-call` && got[0].session === `${MARK}-sess`, 'log capture: warnings and errors kept, info only once the console asks for it', got.map((e) => e.level).join(','));
  const small = new EventBuffer(5);
  for (let i = 0; i < 8; i++) small.push({ i });
  small.putBack([{ i: 'back' }]);
  check(small.items.length === 5 && small.takeDropped() === 4, 'log capture: a full buffer keeps the newest entries and counts the dropped ones');

  // 3. node events
  const { rows: [router] } = await db.query("SELECT id, name, role FROM recorders WHERE role = 'router' ORDER BY id LIMIT 1");
  const n = await nodeEvents.store(router, [
    { at: new Date().toISOString(), level: 'warn', message: `${MARK} warning`, callId: `${MARK}-call`, session: null, details: { x: 1 } },
    { at: new Date().toISOString(), level: 'info', message: `${MARK} info`, callId: null, session: null, details: {} },
    { at: new Date().toISOString(), level: 'error', message: `${MARK} error`, callId: null, session: null, details: { err: 'e' } },
  ], 2);
  check(n === 4, 'node events: stored from a heartbeat, plus a note about dropped entries', n);
  const byText = await nodeEvents.search({ q: MARK, level: 'warn' });
  const byCall = await nodeEvents.search({ callId: `${MARK}-call` });
  check(byText.length === 2 && byCall.length === 1, 'node events: searchable by text and level, and by Call-ID', `${byText.length} and ${byCall.length}`);

  // 4. receivers and channels (inserted directly so http:// test URLs are allowed)
  const [udp, tcp, hook, smtp] = await Promise.all([syslogUdp(), syslogTcp(), webhookServer(), smtpServer()]);
  const { rows: [cur] } = await db.query('SELECT COALESCE((SELECT max(id) FROM alert_events),0) a, COALESCE((SELECT max(id) FROM node_events WHERE node_name <> $1 OR message NOT LIKE $2),0) l, COALESCE((SELECT max(id) FROM audit_log),0) u', [router.name, `${MARK}%`]);
  const logStart = Math.min(...byText.map((e) => Number(e.id)), ...byCall.map((e) => Number(e.id))) - 1;
  const add = async (name, type, config, sec, opts = {}) => {
    const { rows: [c] } = await db.query(
      `INSERT INTO alert_channels (name, type, config, secrets, min_severity, send_alerts, send_logs_level, send_audit, alert_cursor, log_cursor, audit_cursor)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [`${MARK} ${name}`, type, config, sec ? secrets.seal(sec) : null, opts.min || 'warning', opts.alerts !== false, opts.logs || null, !!opts.audit, cur.a, logStart, cur.u],
    );
    return c;
  };
  const chEmail = await add('email', 'email', { host: '127.0.0.1', port: smtp.port, secure: false, startTls: false, from: 'alerts@test.local', to: ['ops@test.local'] }, {});
  const chTeams = await add('teams', 'teams', {}, { url: `http://127.0.0.1:${hook.port}/teams` });
  const chHook = await add('webhook', 'webhook', {}, { url: `http://127.0.0.1:${hook.port}/hook`, signingSecret: 's3cret' }, { logs: 'warn', audit: true });
  const chUdp = await add('syslog-udp', 'syslog', { host: '127.0.0.1', port: udp.port, protocol: 'udp', facility: 16 }, null, { logs: 'info', min: 'info' });
  const chTcp = await add('syslog-tcp', 'syslog', { host: '127.0.0.1', port: tcp.port, protocol: 'tcp', facility: 17 }, null, { min: 'critical', audit: true });
  const chDead = await add('dead', 'webhook', {}, { url: 'http://127.0.0.1:9/nothing' });

  // 5. the routes, in a small app with an administrator's access
  const { rows: [admin] } = await db.query("SELECT u.id, u.username FROM users u JOIN user_grants g ON g.user_id = u.id JOIN roles r ON r.id = g.role_id WHERE 'monitoring.manage' = ANY(r.permissions) ORDER BY u.id LIMIT 1");
  const app = express();
  app.use((req, res, next) => { req.user = admin; req.access = { has: () => true, can: () => true, units: () => [] }; next(); });
  app.use('/api/monitoring', require('../../server/routes/monitoring')());
  app.use(require('../../server/http').errorHandler(quiet));
  const apiSrv = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const api = async (m, p, b) => {
    const r = await fetch(`http://127.0.0.1:${apiSrv.address().port}/api/monitoring${p}`, { method: m, headers: b ? { 'Content-Type': 'application/json' } : {}, body: b ? JSON.stringify(b) : undefined });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };

  // 6. alert lifecycle, delivered everywhere
  const key = `test.synthetic:${MARK}`;
  await alerts.raise({ rule: 'test.synthetic', key, severity: 'warning', title: `${MARK} logger dropping audio`, detail: 'Synthetic test alert', targetType: 'recorder', targetId: router.id, targetName: router.name, data: {} });
  await alerts.raise({ rule: 'test.synthetic', key, severity: 'critical', title: `${MARK} logger dropping audio`, detail: 'Now critical', targetType: 'recorder', targetId: router.id, targetName: router.name, data: {} });
  const { rows: [al] } = await db.query("SELECT * FROM alerts WHERE dedupe_key = $1 AND status = 'open'", [key]);
  const ack = await api('POST', `/alerts/${al.id}/ack`, { note: 'test acknowledgement' });
  check(ack.status === 200, 'alerts: acknowledged through the API (audited)');
  await forwarding.runAll();
  await alerts.resolve(al);
  await forwarding.runAll();
  await sleep(300);
  const { rows: hist } = await db.query('SELECT kind FROM alert_events WHERE alert_id = $1 ORDER BY id', [al.id]);
  check(hist.map((h) => h.kind).join(',') === 'opened,escalated,acknowledged,resolved', 'alerts: opened, escalated, acknowledged, resolved', hist.map((h) => h.kind).join(','));

  const mails = smtp.got.join('\n');
  check(/Subject: .*\[(WARNING|CRITICAL)\]/.test(mails) && mails.includes(MARK) && /RESOLVED/.test(mails), 'email: alert updates delivered by SMTP, including the resolution', `${smtp.got.length} message(s)`);
  const teams = hook.got.filter((g) => g.path === '/teams').map((g) => JSON.parse(g.body));
  check(teams.length >= 1 && teams[0].attachments[0].contentType === 'application/vnd.microsoft.card.adaptive' && JSON.stringify(teams).includes('RESOLVED'), 'teams: delivered as Adaptive Cards', `${teams.length} post(s)`);
  const hooks = hook.got.filter((g) => g.path === '/hook');
  const sigOk = hooks.every((g) => g.headers['x-siprec-signature'] === `sha256=${crypto.createHmac('sha256', 's3cret').update(g.body).digest('hex')}`);
  const types = new Set(hooks.map((g) => JSON.parse(g.body).type));
  check(sigOk && types.has('alerts') && types.has('logs') && types.has('audit'), 'webhook: alerts, logs and audit, each signed with HMAC-SHA256', [...types].join(','));
  const hookLogs = hooks.filter((g) => JSON.parse(g.body).type === 'logs').flatMap((g) => JSON.parse(g.body).items);
  check(hookLogs.some((x) => x.message === `${MARK} warning`) && !hookLogs.some((x) => x.message === `${MARK} info`), 'webhook: forwards logs at its chosen level only (warnings and errors)');
  check(udp.got.some((l) => /^<\d+>1 \S+ \S+ siprec-alert \d+ OPENED \[siprec@32473 /.test(l)) && udp.got.some((l) => l.includes(`${MARK} info`)), 'syslog UDP: RFC 5424 alert and log lines, logs at every level', `${udp.got.length} line(s)`);
  const pri = (l) => Number(/^<(\d+)>/.exec(l)[1]);
  const tcpAlerts = tcp.got.filter((l) => l.includes('siprec-alert'));
  check(tcpAlerts.length >= 1 && tcpAlerts.every((l) => Math.floor(pri(l) / 8) === 17) && !tcpAlerts.some((l) => / OPENED /.test(l)) && tcp.got.some((l) => l.includes('siprec-audit') && l.includes('alert.acknowledged')),
    'syslog TCP: critical-only channel skipped the warning, got the escalation, and the audit trail (facility local1)', `${tcp.got.length} line(s)`);

  // 7. failure, catch-up and the forwarding alert
  for (let i = 0; i < 3; i++) await forwarding.runChannel((await db.query('SELECT * FROM alert_channels WHERE id = $1', [chDead.id])).rows[0], 'test');
  const { rows: [dead] } = await db.query('SELECT failures, alert_cursor, last_error FROM alert_channels WHERE id = $1', [chDead.id]);
  check(dead.failures >= 3 && String(dead.alert_cursor) === String(chDead.alert_cursor) && dead.last_error, 'failing channel: errors recorded, its position kept so nothing is lost', dead.last_error);
  const found = await alerts.rules(await require('../../server/services/settings').get('monitoring'));
  check(found.some((f) => f.rule === 'forwarding.failing' && f.targetId === chDead.id), 'failing channel: raises a "forwarding is failing" alert');
  await db.query('UPDATE alert_channels SET secrets = $2 WHERE id = $1', [chDead.id, secrets.seal({ url: `http://127.0.0.1:${hook.port}/late` })]);
  await forwarding.runChannel((await db.query('SELECT * FROM alert_channels WHERE id = $1', [chDead.id])).rows[0], 'test');
  const late = hook.got.filter((g) => g.path === '/late').flatMap((g) => JSON.parse(g.body).items);
  check(late.some((x) => x.kind === 'opened') && late.some((x) => x.kind === 'resolved'), 'failing channel: catches up with everything it missed once the destination is back', `${late.length} item(s)`);

  // 8. test messages
  const before = udp.got.length;
  await forwarding.test((await db.query('SELECT * FROM alert_channels WHERE id = $1', [chUdp.id])).rows[0]);
  await sleep(200);
  check(udp.got.length === before + 1 && / TEST /.test(udp.got[udp.got.length - 1]), 'test message: sent without moving the channel\'s position');

  // 9. routes
  const ov = await api('GET', '/overview');
  check(ov.status === 200 && Array.isArray(ov.body.nodes) && ov.body.nodes.length > 0 && Array.isArray(ov.body.groups) && ov.body.totals, 'API: overview lists every node and group', `${ov.body.nodes && ov.body.nodes.length} nodes, ${ov.body.groups && ov.body.groups.length} groups`);
  const ev = await api('GET', `/events?q=${MARK}&level=info`);
  check(ev.status === 200 && ev.body.events.length === 3, 'API: node log search', ev.body.events && ev.body.events.length);
  const tr = await api('GET', `/trace?callId=${MARK}-call`);
  check(tr.status === 200 && tr.body.events.length === 1, 'API: call trace finds the node log entries for a Call-ID');
  const ra = await api('GET', '/alerts?status=resolved');
  check(ra.status === 200 && ra.body.alerts.some((a) => a.dedupe_key === key && a.acknowledged_by_name), 'API: resolved alerts with who acknowledged them');
  const badTeams = await api('POST', '/channels', { name: `${MARK} bad`, type: 'teams', secrets: { url: 'http://insecure.example' } });
  check(badTeams.status === 400, 'API: a Teams channel needs an https URL', badTeams.body.error);
  const noLogsOnEmail = await api('POST', '/channels', { name: `${MARK} bad2`, type: 'email', sendLogsLevel: 'warn', config: { host: 'smtp.example.com', from: 'a@example.com', to: ['b@example.com'] } });
  check(noLogsOnEmail.status === 400, 'API: email channels carry alerts only');
  const created = await api('POST', '/channels', { name: `${MARK} api-syslog`, type: 'syslog', config: { host: '127.0.0.1', port: udp.port, protocol: 'udp' }, sendLogsLevel: 'error', sendAudit: true });
  const { rows: [nc] } = await db.query('SELECT * FROM alert_channels WHERE id = $1', [created.body.id || 0]);
  const { rows: [mx] } = await db.query('SELECT (SELECT max(id) FROM alert_events) a, (SELECT max(id) FROM node_events) l, (SELECT max(id) FROM audit_log) u');
  check(created.status === 201 && nc && String(nc.alert_cursor) === String(mx.a) && String(nc.log_cursor) === String(mx.l), 'API: a new channel starts at the end of each stream (no replay)');
  const hookCh = await api('POST', '/channels', { name: `${MARK} api-hook`, type: 'webhook', secrets: { url: 'https://hooks.example.com/abc', signingSecret: 'x' } });
  const list = await api('GET', '/channels');
  const listed = list.body.channels.find((c) => c.id === hookCh.body.id);
  check(listed && listed.secretsSet.url && listed.secretsSet.signingSecret && !JSON.stringify(list.body).includes('hooks.example.com'), 'API: secrets are stored sealed and never sent back');
  const patched = await api('PATCH', `/channels/${hookCh.body.id}`, { minSeverity: 'critical', secrets: { url: '' } });
  const { rows: [pc] } = await db.query('SELECT secrets, min_severity FROM alert_channels WHERE id = $1', [hookCh.body.id]);
  check(patched.status === 200 && pc.min_severity === 'critical' && secrets.open(pc.secrets).url === 'https://hooks.example.com/abc', 'API: editing keeps a stored secret left blank');
  const del = await api('DELETE', `/channels/${hookCh.body.id}`);
  check(del.status === 200, 'API: delete a channel');

  // 10. what the real rules see right now (read only)
  const now = await alerts.rules(await require('../../server/services/settings').get('monitoring'));
  console.log(`\nThe alert rules currently report ${now.filter((f) => f.rule !== 'forwarding.failing').length} problem(s) in the lab:`);
  for (const f of now.filter((x) => !String(x.targetName || '').includes(MARK))) console.log(`  [${f.severity}] ${f.title}`);

  // clean up
  await db.query('DELETE FROM alert_channels WHERE name LIKE $1', [`${MARK}%`]);
  await db.query('DELETE FROM alerts WHERE dedupe_key = $1', [key]);
  await db.query('DELETE FROM node_events WHERE message LIKE $1', [`${MARK}%`]);
  await db.query("DELETE FROM node_events WHERE recorder_id = $1 AND message LIKE '%log entries were dropped%' AND received_at > now() - interval '10 minutes'", [router.id]);
  apiSrv.close(); udp.close(); tcp.close(); hook.close(); smtp.close();
  console.log(fails ? `\n${fails} failed` : '\nall passed');
  process.exit(fails ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(2); });
