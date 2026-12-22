'use strict';
/**
 * Alerts across the estate. Every 15 s the engine evaluates each rule against the current state; a rule
 * returns the problems it sees now. A new problem opens an alert, a worse one escalates it, and an alert
 * whose problem is no longer reported is resolved. Every change is written to alert_events, which is what
 * forwarding channels deliver (services/forwarding.js). Nodes in maintenance or draining raise no alerts.
 *
 * Rules (thresholds in Settings → Monitoring):
 *   node.offline         a node stopped sending heartbeats (a warning while it still answers the console's SIP check)
 *   node.not_answering   a router or logger reports in but no longer answers the console's SIP check
 *   routers.unavailable  no router is in service (nothing reaches a logger), or only one of several is
 *   group.unavailable    no logger in a recording group can take calls, or fewer than its minimum
 *   group.capacity       a recording group is nearly full
 *   router.not_placed    a router could not place calls on any logger (calls not recorded)
 *   logger.quality       a share of a logger's recent recordings have audio problems
 *   logger.abandoned     a logger closed many calls whose BYE never arrived
 *   node.backlog         recordings piling up in a node's upload queue
 *   logger.upload        a logger's uploads are failing and recordings are still held in its spool
 *   node.errors          a node logging many errors
 *   import.failing       an import integration reports errors
 *   calls.missed         calls in the phone system's metadata with no recording
 *   archive.disk         the archive volume is running out of space
 *   forwarding.failing   an alert or log forwarding channel keeps failing
 *   processing.backlog   recordings waiting long for post-processing, or ones that could not be archived
 *   processing.transcript recordings waiting for a transcription server and none is in service
 *   system.test_mode     this console is a test system (short retention, test data deleted), or a test flag is ignored
 *   archive.unlocked     recordings in a WORM store not yet locked (store unreachable or refusing)
 *   archive.not_worm     a live system archiving new recordings to a folder rather than a WORM store
 *   database.slow        the console's database has been slow to answer, or short of connections, for over a minute
 *   database.outage      the console could not reach its database (raised once it is back: alerts are stored there)
 */
const fs = require('fs');
const roles = require('./node-roles');
const { db } = require('../db');
const settings = require('./settings');
const topology = require('./topology');
const probe = require('./sip-probe');
const types = require('./integration-types');
const paths = require('../paths');

const RANK = { info: 1, warning: 2, critical: 3 };
const RULES = ['node.offline', 'node.not_answering', 'routers.unavailable', 'integration.no_router', 'node.join_pending', 'group.unavailable', 'group.capacity', 'router.not_placed', 'logger.quality', 'logger.abandoned',
  'node.backlog', 'logger.upload', 'node.errors', 'import.failing', 'calls.missed', 'archive.disk', 'forwarding.failing', 'processing.backlog', 'processing.transcript',
  'system.test_mode', 'archive.unlocked', 'archive.not_worm', 'database.slow', 'database.outage'];

const quiet = (n) => !n.enabled || n.mode === 'maintenance' || n.mode === 'draining';
const ago = (iso) => (iso ? Math.round((Date.now() - new Date(iso).getTime()) / 1000) : null);
const pct = (a, b) => (b > 0 ? Math.round((a / b) * 100) : 0);

// router counters between evaluations (reset when the console restarts: no alert for counts from before)
const routerSeen = new Map(); // router id -> { noLogger, startedAt, recent: [{at, n}] }

/* ------------------------------------------------------------------ rules */

async function rules(m) {
  const all = await topology.loadAll();
  const { groups, sources } = all;
  const nodes = all.nodes.filter((n) => !require('./node-roles').retiredAndSilent(n, topology.isOnline(n)));
  const out = [];
  const add = (x) => out.push(x);

  // node.offline
  for (const n of nodes) {
    if (quiet(n)) continue;
    const age = ago(n.last_seen_at);
    if (age === null || age > m.offlineAfterSec) {
      // no heartbeats, but it answers the console's own SIP check: it is still taking calls and only its reporting is lost
      const taking = probe.answering(n.id);
      const said = age === null ? `${n.name} (${n.role}) has never sent a heartbeat.` : `${n.name} (${n.role}) last sent a heartbeat ${age} s ago.`;
      add({
        rule: 'node.offline', key: `node.offline:recorder:${n.id}`, severity: roles.outboundOnly(n.role) || taking ? 'warning' : 'critical',
        title: taking ? `${n.name} is not reporting to the console (it still answers calls)` : `${n.name} is not responding`,
        detail: taking
          ? `${said} It answers the console's SIP check, so it is still in service: check its connection to the console. Its recordings wait in its spool until then.`
          : roles.outboundOnly(n.role) ? said : `${said} It does not answer the console's SIP check either.`,
        targetType: 'recorder', targetId: n.id, targetName: n.name, data: { role: n.role, lastSeenAt: n.last_seen_at },
      });
    }
  }

  // node.not_answering: heartbeats arrive, but the node's SIP port no longer answers the console (it did before)
  for (const n of nodes) {
    if (quiet(n) || roles.outboundOnly(n.role) || !probe.failing(n.id)) continue;
    const age = ago(n.last_seen_at);
    if (age === null || age > m.offlineAfterSec) continue; // not reporting either: node.offline covers it
    const v = probe.view(n.id);
    add({
      rule: 'node.not_answering', key: `node.not_answering:recorder:${n.id}`, severity: 'critical',
      title: `${n.name} reports in but does not answer calls`,
      detail: `The console's SIP check to ${v.address} (${v.transport}) has failed ${v.fails} times running: ${v.error}. It answered before${v.lastOkAt ? `, last at ${v.lastOkAt.slice(11, 19)} UTC` : ''}. ${n.role === 'router' ? 'Sources that send to it get no answer.' : 'Routers place calls elsewhere, but calls sent straight to it are not recorded.'}`,
      targetType: 'recorder', targetId: n.id, targetName: n.name, data: { role: n.role, address: v.address, error: v.error },
    });
  }

  // node.join_pending: a new server asked to join and waits for an admin (Integrations → Recorders → Join requests)
  {
    const waiting = await require('./node-join').pendingCount();
    if (waiting) {
      add({
        rule: 'node.join_pending', key: 'node.join_pending:estate', severity: 'info',
        title: `${waiting} server(s) waiting to join`,
        detail: 'A new logger, router, import server or Auden Transcription asked to join from the Auden app. Check its code and approve or reject it under Integrations → Recorders → Join requests.',
        targetType: 'estate', targetId: null, targetName: 'Join requests', data: { waiting },
      });
    }
  }

  // routers.unavailable: the routers are the only address the sources are given. With none in service no call
  // reaches a logger, however healthy the loggers are, so this is raised for the estate and not only per router
  // (acknowledging one router's "not responding" alert must not be the last anyone hears of it).
  {
    const routers = nodes.filter((n) => n.role === 'router' && n.enabled);
    // in service: reporting or answering the console's SIP check, and not failing that check
    const up = routers.filter((n) => n.mode === 'active' && (topology.isOnline(n) || probe.answering(n.id)) && !probe.failing(n.id));
    if (routers.length && !up.length) {
      add({
        rule: 'routers.unavailable', key: 'routers.unavailable:estate', severity: 'critical',
        title: 'No router is in service — new calls are not being recorded',
        detail: `None of the ${routers.length} router(s) is online and in service (${routers.map((n) => n.name).join(', ')}). SIPREC, Cisco and IPTrade sources send their calls to the routers, so those calls are not reaching a logger.`,
        targetType: 'estate', targetId: null, targetName: 'Routers', data: { routers: routers.length, inService: 0 },
      });
    } else if (routers.length > 1 && up.length === 1) {
      add({
        rule: 'routers.unavailable', key: 'routers.unavailable:estate', severity: 'warning',
        title: 'Only one router is in service',
        detail: `${up[0].name} is the only one of ${routers.length} routers online and in service. If it fails, new calls are not recorded.`,
        targetType: 'estate', targetId: null, targetName: 'Routers', data: { routers: routers.length, inService: 1 },
      });
    }

    // integration.no_router: with dedicated routers, an integration can lose all of its routers while others are up
    if (up.length) {
      const alloc = await topology.routerAllocation(nodes.filter((n) => n.role === 'router'));
      for (const s of sources.filter((x) => types.viaRouter(x.type) || x.type === 'bt_vrcommand')) {
        const mine = routers.filter((n) => alloc.usesRouter(n.id, s.integration_id));
        if (mine.some((n) => up.includes(n))) continue;
        add({
          rule: 'integration.no_router', key: `integration.no_router:${s.integration_id}`, severity: 'critical',
          title: `No router in service takes calls from ${s.name} — its calls are not being recorded`,
          detail: mine.length
            ? `${s.name} sends its calls to ${mine.map((n) => n.name).join(', ')}, and none of them is online and in service.`
            : `No router takes calls from ${s.name}: it has no routers of its own and there are no shared routers. Give it a router on its Routers & loggers tab.`,
          targetType: 'integration', targetId: s.integration_id, targetName: s.name, data: { routers: mine.length, inService: 0 },
        });
      }
    }
  }

  // group.unavailable and group.capacity
  for (const g of groups) {
    if (!sources.some((s) => String(s.group_id) === String(g.id))) continue; // a group that records nothing
    const members = nodes.filter((n) => n.role === 'logger' && n.enabled && String(n.group_id) === String(g.id));
    const available = members.filter((n) => n.mode === 'active' && topology.isOnline(n));
    const need = Math.max(g.min_active_loggers || 0, g.redundancy === '2n' ? 2 : 1);
    if (available.length === 0) {
      add({
        rule: 'group.unavailable', key: `group.unavailable:group:${g.id}`, severity: 'critical',
        title: `No logger in ${g.name} can take calls`,
        detail: `Calls from ${g.name}'s sources are not being recorded. ${members.length} logger(s) in the group, none online and in service.`,
        targetType: 'recording_group', targetId: g.id, targetName: g.name, data: { members: members.length },
      });
    } else if (available.length < need) {
      add({
        rule: 'group.unavailable', key: `group.unavailable:group:${g.id}`, severity: 'warning',
        title: `${g.name} has fewer loggers in service than it needs`,
        detail: `${available.length} of ${members.length} logger(s) online and in service; the group needs ${need}.`,
        targetType: 'recording_group', targetId: g.id, targetName: g.name, data: { available: available.length, need },
      });
    }
    const limit = available.reduce((s, n) => s + topology.limit(n), 0);
    const used = available.reduce((s, n) => s + (Number((n.status || {}).activeCalls) || 0), 0);
    const usage = pct(used, limit);
    if (limit > 0 && usage >= m.capacityWarnPct) {
      add({
        rule: 'group.capacity', key: `group.capacity:group:${g.id}`, severity: usage >= m.capacityCriticalPct ? 'critical' : 'warning',
        title: `${g.name} is ${usage}% full`,
        detail: `${used} of ${limit} calls in use across ${available.length} logger(s). New calls are refused when it is full.`,
        targetType: 'recording_group', targetId: g.id, targetName: g.name, data: { used, limit, usage },
      });
    }
  }

  // router.not_placed: calls a router could not place on any logger in the last 5 minutes
  const now = Date.now();
  for (const n of nodes.filter((x) => x.role === 'router')) {
    const st = n.status || {};
    // calls it could not place on any logger, plus calls it could not move off a failed logger
    const count = (Number(st.noLogger) || 0) + (Number(st.callsNotMoved) || 0);
    let seen = routerSeen.get(n.id);
    if (!seen || seen.startedAt !== st.startedAt || count < seen.noLogger) {
      seen = { noLogger: count, startedAt: st.startedAt, recent: (seen && seen.startedAt === st.startedAt) ? seen.recent : [] };
      routerSeen.set(n.id, seen);
    } else if (count > seen.noLogger) {
      seen.recent.push({ at: now, n: count - seen.noLogger });
      seen.noLogger = count;
    }
    seen.recent = seen.recent.filter((x) => now - x.at < 5 * 60000);
    const lost = seen.recent.reduce((s, x) => s + x.n, 0);
    if (lost > 0 && n.enabled) {
      add({
        rule: 'router.not_placed', key: `router.not_placed:recorder:${n.id}`, severity: 'critical',
        title: `${n.name} could not place ${lost} call(s) in the last 5 minutes`,
        detail: `No logger in the recording group had room or was available — for new calls, or to move calls off a failed logger — so these calls (or the rest of them) were not recorded. Check the group's capacity and loggers.`,
        targetType: 'recorder', targetId: n.id, targetName: n.name, data: { notPlaced: lost },
      });
    }
  }

  // logger.quality and logger.abandoned (last 15 minutes)
  const { rows: q } = await db().query(
    `SELECT r.recorder_id, COUNT(*)::int AS total,
       COUNT(*) FILTER (WHERE r.quality_flag IS NOT NULL AND r.quality_flag <> 'ok')::int AS flagged,
       COUNT(*) FILTER (WHERE r.quality_flag = 'no_audio')::int AS no_audio,
       COUNT(*) FILTER (WHERE r.quality_flag = 'incomplete')::int AS incomplete,
       COUNT(*) FILTER (WHERE r.quality_flag = 'late_start')::int AS late_start,
       COUNT(*) FILTER (WHERE r.end_reason LIKE 'no audio%')::int AS abandoned
     FROM recordings r WHERE r.archived_at > now() - interval '15 minutes' AND r.quality_flag IS NOT NULL
     GROUP BY r.recorder_id`,
  );
  for (const x of q) {
    const n = nodes.find((y) => String(y.id) === String(x.recorder_id));
    if (!n || !n.enabled) continue;
    const share = pct(x.flagged, x.total);
    if (x.total >= m.qualityMinCalls && share >= m.qualityWarnPct) {
      add({
        rule: 'logger.quality', key: `logger.quality:recorder:${n.id}`, severity: share >= m.qualityCriticalPct ? 'critical' : 'warning',
        title: `${n.name}: ${share}% of recent recordings have audio problems`,
        detail: `In the last 15 minutes, ${x.flagged} of ${x.total} recordings: ${x.incomplete} incomplete, ${x.late_start} started late, ${x.no_audio} with no audio. Audio is being lost before it reaches the logger, or the logger is overloaded.`,
        targetType: 'recorder', targetId: n.id, targetName: n.name, data: x,
      });
    }
    if (x.abandoned >= m.lostByeWarn) {
      add({
        rule: 'logger.abandoned', key: `logger.abandoned:recorder:${n.id}`, severity: 'warning',
        title: `${n.name} closed ${x.abandoned} abandoned calls in 15 minutes`,
        detail: 'These calls stopped sending audio and their BYE never reached the logger, so the no-audio timeout closed them. The source may have failed, or BYEs are being lost.',
        targetType: 'recorder', targetId: n.id, targetName: n.name, data: { abandoned: x.abandoned },
      });
    }
  }

  // node.backlog
  for (const n of nodes) {
    if (quiet(n)) continue;
    const spool = Number((n.status || {}).spoolSessions) || 0;
    if (spool >= m.uploadBacklogWarn) {
      add({
        rule: 'node.backlog', key: `node.backlog:recorder:${n.id}`, severity: 'warning',
        title: `${n.name} has ${spool} recordings waiting to upload`,
        detail: backlogDetail(n.status || {}),
        targetType: 'recorder', targetId: n.id, targetName: n.name, data: { spool, uploadErrors: (n.status || {}).uploadErrors || 0 },
      });
    }
  }

  // logger.upload: a failed attempt with recordings still held. The spool retries until the console accepts them.
  for (const n of nodes) {
    if (quiet(n) || (n.role !== 'logger' && n.role !== 'importer')) continue;
    const st = n.status || {};
    const held = Number(st.spoolSessions) || 0;
    const failed = Number(st.uploadErrors) || 0;
    if (held < 1 || failed < 1) continue;
    const last = st.lastUploadError ? ` Latest: ${String(st.lastUploadError).slice(0, 300)}` : '';
    add({
      rule: 'logger.upload', key: `logger.upload:recorder:${n.id}`, severity: 'warning',
      title: `${n.name}: ${held} recording(s) could not be uploaded`,
      detail: `They stay in the spool and are retried until the console accepts them. ${failed} upload attempt(s) have failed since this server started.${last}`,
      targetType: 'recorder', targetId: n.id, targetName: n.name, data: { spool: held, uploadErrors: failed },
    });
  }

  // node.errors (last 5 minutes)
  const { rows: errs } = await db().query(
    `SELECT recorder_id, COUNT(*)::int AS n, (array_agg(message ORDER BY id DESC))[1] AS last
     FROM node_events WHERE level IN ('error', 'fatal') AND at > now() - interval '5 minutes' GROUP BY recorder_id`,
  );
  for (const e of errs) {
    const n = nodes.find((y) => String(y.id) === String(e.recorder_id));
    if (!n || quiet(n) || e.n < m.nodeErrorsWarn) continue;
    add({
      rule: 'node.errors', key: `node.errors:recorder:${n.id}`, severity: 'warning',
      title: `${n.name} logged ${e.n} errors in 5 minutes`,
      detail: `Latest: ${e.last}`, targetType: 'recorder', targetId: n.id, targetName: n.name, data: { errors: e.n },
    });
  }

  // import.failing
  const { rows: imp } = await db().query(
    `SELECT id, name, import_status FROM integrations WHERE enabled AND importer_id IS NOT NULL AND import_status->>'state' = 'error'`,
  );
  const { rows: cdrBad } = await db().query(
    `SELECT id, name, cdr_status FROM integrations WHERE enabled AND (config->>'cdrEnabled')::boolean IS TRUE AND cdr_status->>'state' = 'error'`,
  );
  for (const i of cdrBad) {
    add({
      rule: 'import.failing', key: `import.failing:cdr:${i.id}`, severity: 'warning',
      title: `CDR import for ${i.name} is failing`, detail: i.cdr_status.error || 'The CDR folder could not be read.',
      targetType: 'integration', targetId: i.id, targetName: i.name, data: { folder: i.cdr_status.folder },
    });
  }
  for (const i of imp) {
    add({
      rule: 'import.failing', key: `import.failing:integration:${i.id}`, severity: 'warning',
      title: `Imports from ${i.name} are failing`,
      detail: (i.import_status && i.import_status.detail) || 'The import server reports an error.',
      targetType: 'integration', targetId: i.id, targetName: i.name, data: { lastSuccessAt: (i.import_status || {}).lastSuccessAt || null },
    });
  }

  // calls.missed (last hour, after the grace period)
  const { missedAfterMinutes } = await settings.get('wba');
  const { rows: [miss] } = await db().query(
    `SELECT COUNT(*)::int AS n FROM source_calls s WHERE s.recording_id IS NULL AND s.start_time > now() - interval '60 minutes'
       AND COALESCE(s.end_time, s.start_time) < now() - ($1 || ' minutes')::interval`, [String(missedAfterMinutes)],
  );
  if (miss.n > 0) {
    add({
      rule: 'calls.missed', key: 'calls.missed:estate', severity: 'warning',
      title: `${miss.n} call(s) in the last hour have no recording`,
      detail: 'The phone system reported these calls, but no recording arrived. See Completeness.',
      targetType: 'estate', targetId: null, targetName: 'Completeness', data: { missed: miss.n },
    });
  }

  // archive.disk
  try {
    const root = paths.ensure((await settings.get('archive')).root);
    const s = fs.statfsSync(root);
    const freePct = Math.round((Number(s.bavail) / Number(s.blocks)) * 100);
    if (freePct <= m.diskWarnPct) {
      add({
        rule: 'archive.disk', key: 'archive.disk:archive', severity: freePct <= m.diskCriticalPct ? 'critical' : 'warning',
        title: `Archive disk has ${freePct}% free space`,
        detail: `${Math.round((Number(s.bavail) * Number(s.bsize)) / 1073741824)} GB free on the volume holding ${root}. When it is full, recordings stay in the loggers' spools.`,
        targetType: 'archive', targetId: null, targetName: root, data: { freePct },
      });
    }
  } catch { /* statfs not available: skip */ }

  // processing.backlog
  const ps = await require('./processing').stats();
  if (ps.transcript > 0) {
    const { rows: [live] } = await db().query(
      `SELECT COUNT(*)::int AS n FROM recorders WHERE ${roles.TRANSCRIBE_SQL} AND enabled AND mode = 'active' AND last_seen_at > now() - interval '60 seconds'`,
    );
    if (!live.n) {
      add({
        rule: 'processing.transcript', key: 'processing.transcript:console', severity: 'warning',
        title: `${ps.transcript} recording(s) are waiting for a transcript`,
        detail: 'Auden Oversight is not taking transcription jobs. The calls are already in the archive and can be searched. A server adds the transcript when it catches up.',
        targetType: 'console', targetId: null, targetName: 'Transcription', data: { waiting: ps.transcript },
      });
    }
  }
  if (ps.failed > 0 || ps.old > 0) {
    add({
      rule: 'processing.backlog', key: 'processing.backlog:console', severity: ps.failed > 0 ? 'critical' : 'warning',
      title: ps.failed > 0 ? `${ps.failed} recording(s) could not be archived` : `${ps.old} recording(s) waiting more than 5 minutes to be archived`,
      detail: ps.failed > 0
        ? 'Their files are kept on the console (data/processing) but post-processing and the fallback both failed. See the console log.'
        : `${ps.waiting} recording(s) are queued to be written to the archive. A transcript is added after that. The oldest arrived at ${new Date(ps.oldest).toISOString()}.`,
      targetType: 'console', targetId: null, targetName: 'Post-processing', data: ps,
    });
  }

  // database.slow / database.outage (services/db-health.js). While the database is down these rules cannot run at
  // all (alerts live in it), so an outage is raised when it is back and stays open for 15 minutes as the record of it.
  const dbh = require('./db-health').view();
  const dbName = dbh.target ? `${dbh.target.database} on ${dbh.target.host}:${dbh.target.port}` : 'Database';
  if (dbh.state === 'slow' && dbh.slowSince && Date.now() - new Date(dbh.slowSince).getTime() >= 60000) {
    add({
      rule: 'database.slow', key: 'database.slow:console', severity: 'warning',
      title: dbh.pool.waiting > 0 ? `Database short of connections (${dbh.pool.waiting} request(s) waiting)` : `Database slow to answer (${dbh.latencyMs} ms)`,
      detail: `The console's checks of ${dbName} have taken over ${dbh.slowMs} ms, or waited for a free connection, since ${dbh.slowSince}. Searches and uploads will be slow. Capture is not affected: loggers keep recordings in their spools until the console takes them.`,
      targetType: 'database', targetId: null, targetName: dbName, data: { latencyMs: dbh.latencyMs, pool: dbh.pool },
    });
  }
  if (dbh.recentOutage) {
    const o = dbh.recentOutage;
    add({
      rule: 'database.outage', key: `database.outage:${o.from}`, severity: o.seconds >= 60 ? 'critical' : 'warning',
      title: `Database was unreachable for ${o.seconds >= 120 ? `${Math.round(o.seconds / 60)} minutes` : `${o.seconds} seconds`}`,
      detail: `The console could not reach ${dbName} from ${o.from} to ${o.to}${o.error ? ` (${o.error})` : ''}. Users could not sign in or search, and uploads were held on the loggers until it was back. Check the loggers' spools have emptied.`,
      targetType: 'database', targetId: null, targetName: dbName, data: o,
    });
  }

  // system.test_mode: never silent: a test system deletes recordings a live one must keep for years
  const ts = require('../test-system').status();
  if (ts.on || ts.problem) {
    add({
      rule: 'system.test_mode', key: 'system.test_mode:console', severity: 'warning',
      title: ts.on ? 'This console is a test system' : 'Test-system setting ignored',
      detail: ts.on
        ? `Recordings can be kept for as little as 1 day and test recordings are deleted (config/local.json "testSystem" names this server, ${ts.configured}). A live system must never have this set.`
        : `${ts.problem}. Remove it from config/local.json on a live system.`,
      targetType: 'console', targetId: null, targetName: 'Configuration', data: { testSystem: ts.on, configured: ts.configured },
    });
  }

  // archive.unlocked: files uploaded but not yet under COMPLIANCE retention / legal hold (archive-lock.js keeps trying)
  const lk = await require('./archive-lock').pending();
  if (lk.n > 0 && lk.oldest && Date.now() - new Date(lk.oldest).getTime() > 10 * 60000) {
    add({
      rule: 'archive.unlocked', key: 'archive.unlocked:archive', severity: 'critical',
      title: `${lk.n} recording(s) not yet locked in the archive`,
      detail: `Their files are in the WORM store but its retention lock or legal hold has not been applied since ${new Date(lk.oldest).toISOString()}; until then they could be deleted from the store. See the console log (archive lock).`,
      targetType: 'archive', targetId: null, targetName: 'Archive', data: lk,
    });
  }

  // archive.not_worm: a live system must keep recordings where they cannot be changed or deleted (SEC 17a-4, MiFID II)
  {
    const archive = require('./archive-store');
    const s = archive.get(archive.defaultName());
    if (!s.worm && !require('../test-system').isTestSystem()) {
      add({
        rule: 'archive.not_worm', key: 'archive.not_worm:archive', severity: 'warning',
        title: 'New recordings are archived to a folder, not a WORM store',
        detail: `Store "${s.name}" (${await s.location()}) can be changed or deleted by an administrator of the server. Configure an S3 Object Lock store in config/local.json ("archiveStores", "archiveStore").`,
        targetType: 'archive', targetId: null, targetName: s.name, data: { store: s.name, type: s.type },
      });
    }
  }

  // forwarding.failing
  const { rows: ch } = await db().query('SELECT id, name, type, failures, last_error FROM alert_channels WHERE enabled AND failures >= 3');
  for (const c of ch) {
    add({
      rule: 'forwarding.failing', key: `forwarding.failing:channel:${c.id}`, severity: 'warning',
      title: `Forwarding to ${c.name} is failing`,
      detail: `${c.failures} attempts in a row failed: ${c.last_error || 'unknown error'}. Alerts and logs are held and sent when it recovers.`,
      targetType: 'alert_channel', targetId: c.id, targetName: c.name, data: { failures: c.failures },
    });
  }
  return out;
}

/* ------------------------------------------------------------------ alert lifecycle */

function payload(a) {
  return {
    id: Number(a.id), rule: a.rule, severity: a.severity, status: a.status, title: a.title, detail: a.detail,
    target: { type: a.target_type, id: a.target_id, name: a.target_name }, data: a.data,
    firstAt: a.first_at, lastAt: a.last_at, resolvedAt: a.resolved_at,
  };
}

async function event(c, a, kind) {
  await c.query('INSERT INTO alert_events (alert_id, kind, severity, payload) VALUES ($1,$2,$3,$4)', [a.id, kind, a.severity, payload(a)]);
}

/** Opens, updates or escalates the alert for one finding. */
async function raise(f) {
  const c = await db().connect();
  try {
    await c.query('BEGIN');
    const { rows: [open] } = await c.query("SELECT * FROM alerts WHERE dedupe_key = $1 AND status = 'open' FOR UPDATE", [f.key]);
    if (!open) {
      const { rows: [a] } = await c.query(
        `INSERT INTO alerts (rule, dedupe_key, severity, title, detail, target_type, target_id, target_name, data, notified_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, now()) RETURNING *`,
        [f.rule, f.key, f.severity, f.title, f.detail || null, f.targetType || null, f.targetId == null ? null : String(f.targetId), f.targetName || null, f.data || {}],
      );
      await event(c, a, 'opened');
    } else {
      const worse = RANK[f.severity] > RANK[open.severity];
      const { rows: [a] } = await c.query(
        // an acknowledged alert that gets worse needs looking at again: its acknowledgement is dropped, so it is
        // counted and shown as open once more (acknowledged alerts are left out of the counts and dashboards)
        `UPDATE alerts SET severity = $2, title = $3, detail = $4, data = $5, last_at = now(),
           acknowledged_by = CASE WHEN $6 THEN NULL ELSE acknowledged_by END, acknowledged_at = CASE WHEN $6 THEN NULL ELSE acknowledged_at END,
           ack_note = CASE WHEN $6 THEN NULL ELSE ack_note END WHERE id = $1 RETURNING *`,
        [open.id, f.severity, f.title, f.detail || null, f.data || {}, worse],
      );
      if (worse) await event(c, a, 'escalated');
    }
    await c.query('COMMIT');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    if (err.code !== '23505') throw err; // another evaluation opened it at the same moment
  } finally {
    c.release();
  }
}

async function resolve(a) {
  const c = await db().connect();
  try {
    await c.query('BEGIN');
    const { rows: [r] } = await c.query(
      "UPDATE alerts SET status = 'resolved', resolved_at = now(), last_at = now() WHERE id = $1 AND status = 'open' RETURNING *", [a.id],
    );
    if (r) await event(c, r, 'resolved');
    await c.query('COMMIT');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}

/** One evaluation: raise what the rules report, resolve what they no longer report, send reminders. */
async function evaluate() {
  const m = await settings.get('monitoring');
  const found = await rules(m);
  const keys = new Set(found.map((f) => f.key));
  for (const f of found) await raise(f);
  const { rows: open } = await db().query("SELECT * FROM alerts WHERE status = 'open'");
  for (const a of open) if (RULES.includes(a.rule) && !keys.has(a.dedupe_key)) await resolve(a);
  if (m.renotifyMinutes > 0) {
    const { rows: due } = await db().query(
      `UPDATE alerts SET notified_at = now() WHERE status = 'open' AND severity = 'critical' AND acknowledged_at IS NULL
         AND COALESCE(notified_at, first_at) < now() - ($1 || ' minutes')::interval RETURNING *`, [String(m.renotifyMinutes)],
    );
    for (const a of due) await event(db(), a, 'reminder');
  }
  return { open: keys.size };
}

async function acknowledge(id, user, note) {
  const c = await db().connect();
  try {
    await c.query('BEGIN');
    const { rows: [a] } = await c.query(
      "UPDATE alerts SET acknowledged_by = $2, acknowledged_at = now(), ack_note = $3 WHERE id = $1 AND status = 'open' RETURNING *",
      [id, user.id, note || null],
    );
    if (a) await event(c, { ...a, data: { ...a.data, acknowledgedBy: user.username, note: note || null } }, 'acknowledged');
    await c.query('COMMIT');
    return a || null;
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}

async function list({ status = 'open', limit = 200 } = {}) {
  const where = status === 'all' ? 'true' : status === 'resolved' ? "a.status = 'resolved'" : "a.status = 'open'";
  const { rows } = await db().query(
    `SELECT a.*, u.username AS acknowledged_by_name FROM alerts a LEFT JOIN users u ON u.id = a.acknowledged_by
     WHERE ${where} ORDER BY (a.status = 'open') DESC, CASE a.severity WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END, a.last_at DESC
     LIMIT $1`, [Math.min(Number(limit) || 200, 1000)],
  );
  return rows;
}

/** Starts the engine: every 15 s, and once shortly after start-up (nodes need a moment to send heartbeats). */
function start(log) {
  let busy = false;
  const run = async () => {
    if (busy) return;
    busy = true;
    try { await evaluate(); } catch (err) { log.error({ err: err.message }, 'alert evaluation failed'); } finally { busy = false; }
  };
  setTimeout(run, 20000);
  setInterval(run, 15000);
}

/** Why a node's spool is backing up: decoding, a busy server holding background work back, or uploads failing. */
function backlogDetail(st) {
  const safe = 'Recordings are safe in the node\'s spool but are not yet in the archive.';
  const dec = st.decoding || {};
  const busy = st.contention && st.contention.busy;
  if (Number(dec.waiting) > 0) return `${safe} ${dec.waiting} are waiting to be decoded (G.722 / G.729 / Opus) before they can be uploaded${busy ? ` — the server is busy (${busy}), so decoding is held back to keep capturing calls` : ''}. They upload on their own as decoding catches up.`;
  if (busy) return `${safe} The server is busy (${busy}): uploads are held back so calls keep being captured, and catch up when it is quieter.`;
  return `${safe} Check the node can reach the console and the console is accepting uploads.`;
}

module.exports = { start, evaluate, rules, raise, resolve, acknowledge, list, payload, RULES, RANK };
