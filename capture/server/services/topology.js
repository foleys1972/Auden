'use strict';
/**
 * Recording topology (spec Part 9): recording groups, logger/router health, server modes,
 * drain progress, impact checks, the placement view routers use, and maintenance windows.
 */
const dns = require('dns').promises;
const roles = require('./node-roles');
const { db, tx } = require('../db');
const audit = require('./audit');
const sourceAdmission = require('./source-admission');

const FRESH_MS = 20000; // a node is online if it sent a heartbeat this recently

const isOnline = (r) => !!r.last_seen_at && Date.now() - new Date(r.last_seen_at).getTime() < FRESH_MS;
const calls = (r) => Number((r.status || {}).activeCalls) || 0;
/** The console's limit for a logger: the lower of its own limit and its pool's calls-per-logger setting. */
const consoleLimit = (r) => Math.min(Number(r.max_sessions) || 0, Number(r.group_max_calls) || Infinity);
/** Calls a logger takes: the console's limit, capped by what its RTP port range can hold (reported in heartbeats). */
const limit = (r) => Math.min(consoleLimit(r), Number((r.status || {}).portCapacity) || Infinity);
/** Which setting decides a logger's limit: 'pool', 'logger' or 'ports'. */
const limitSource = (r) => {
  const l = limit(r);
  if (Number((r.status || {}).portCapacity) === l && l < consoleLimit(r)) return 'ports';
  return Number(r.group_max_calls) === l && l < Number(r.max_sessions) ? 'pool' : 'logger';
};
const spool = (r) => Number((r.status || {}).spoolSessions) || 0;
/** Addresses a logger is answering for the IPTrade recorder API, from its heartbeat. */
function vrcListeners(n) {
  const list = (n.status || {}).vrcListeners;
  return Array.isArray(list) ? list.filter((a) => /^[A-Za-z0-9.-]+:\d{1,5}$/.test(String(a))) : [];
}

/** IPv4 addresses of the recording routers, so a logger can recognise a forwarded IPTrade session. */
async function routerPeerAddresses() {
  const { rows } = await db().query(`SELECT status FROM recorders WHERE role = 'router' AND enabled`);
  const ips = new Set();
  for (const r of rows) {
    const s = r.status || {};
    const seen = String(s.address || '').replace(/^::ffff:/, '');
    if (/^(\d{1,3}\.){3}\d{1,3}$/.test(seen)) ips.add(seen);
    const advertised = String(s.sipAddress || '').split(':')[0];
    if (/^(\d{1,3}\.){3}\d{1,3}$/.test(advertised)) ips.add(advertised);
  }
  return [...ips];
}

async function sourceSyncAvailable() {
  const { rows } = await db().query("SELECT last_seen_at, status FROM recorders WHERE role = 'router' AND enabled");
  return rows.length > 0 && rows.every((r) => isOnline(r) && (r.status || {}).sourceAdmissionProtocol === 1);
}

/** IPs / CIDR ranges for integration server addresses (host names resolved). */
async function resolveAddresses(addresses, log, { strict = false } = {}) {
  const out = new Set();
  for (const a of addresses) {
    if (/^(\d{1,3}\.){3}\d{1,3}(\/\d{1,2})?$/.test(a)) { out.add(a); continue; }
    const host = a.replace(/^[a-z]+:\/\//i, '').split('/')[0].replace(/:\d+$/, '');
    if (/^(\d{1,3}\.){3}\d{1,3}$/.test(host)) { out.add(host); continue; }
    try {
      const found = await dns.lookup(host, { all: true, family: 4 });
      if (!found.length) throw new Error('no IPv4 addresses returned');
      for (const x of found) out.add(x.address);
    } catch (err) {
      if (log) log.warn({ host }, 'could not resolve integration server address');
      if (strict) throw new Error(`could not resolve integration server address ${host}: ${err.message}`);
    }
  }
  return [...out];
}

async function loadAll(c = db()) {
  const [{ rows: groups }, { rows: sources }, { rows: nodes }] = await Promise.all([
    c.query(`SELECT g.*, o.name AS org_unit_name FROM recording_groups g JOIN org_units o ON o.id = g.org_unit_id ORDER BY g.name`),
    c.query(`SELECT s.group_id, i.id AS integration_id, i.name, i.type FROM recording_group_sources s JOIN integrations i ON i.id = s.integration_id ORDER BY i.name`),
    c.query(`SELECT r.id, r.name, r.role, r.group_id, r.org_unit_id, r.integration_id, r.enabled, r.mode, r.mode_reason, r.mode_set_at, r.drain_move,
               r.max_sessions, r.last_seen_at, r.status, r.token_hint, u.username AS mode_set_by_name, g.max_calls_per_logger AS group_max_calls,
               rr.status AS restart_status
             FROM recorders r LEFT JOIN users u ON u.id = r.mode_set_by LEFT JOIN recording_groups g ON g.id = r.group_id
             LEFT JOIN LATERAL (
               SELECT status FROM recorder_restart_requests
               WHERE recorder_id = r.id AND status IN ('pending', 'delivered')
               ORDER BY id DESC LIMIT 1
             ) rr ON true
             ORDER BY r.role, r.name`),
  ]);
  return { groups, sources, nodes };
}

/** Logger eligible for new calls. */
const eligible = (n) => n.role === 'logger' && n.enabled && n.mode === 'active' && isOnline(n) && calls(n) < limit(n);

/**
 * What changes if a node is drained. @returns {{warnings:string[], blocking:boolean, eligibleAfter:number, capacityAfter:number}}
 */
async function impact(recorderId, newMode, opts = {}) {
  const { groups, sources, nodes } = await loadAll();
  const node = nodes.find((n) => n.id === Number(recorderId));
  if (!node) return null;
  const warnings = [];
  let blocking = false;
  if (newMode !== 'draining' && newMode !== 'maintenance') {
    if (!isOnline(node)) warnings.push(`${node.name} is not sending heartbeats — it will receive calls only once it is back online.`);
    return { warnings, blocking, eligibleAfter: null, capacityAfter: null };
  }
  if (node.role === 'router') {
    const others = nodes.filter((n) => n.role === 'router' && n.id !== node.id && n.enabled && n.mode === 'active' && isOnline(n));
    if (!others.length) { blocking = true; warnings.push('This is the last router in service: SBCs and CUCM would have nowhere to send new calls, so no new calls would be recorded.'); }
    else {
      // per integration: this may be the only router in service that an integration's PBX / SBC sends to
      const alloc = await routerAllocation(nodes.filter((n) => n.role === 'router'));
      const stranded = sources.filter((s) => alloc.usesRouter(node.id, s.integration_id) && !others.some((o) => alloc.usesRouter(o.id, s.integration_id)))
        .map((s) => s.name);
      if (stranded.length) {
        blocking = true;
        warnings.push(`No other router in service takes calls from ${stranded.join(', ')}: NEW CALLS FROM ${stranded.length === 1 ? 'IT' : 'THEM'} WILL NOT BE RECORDED while this router is drained.`);
      } else warnings.push(`${others.length} other router(s) stay in service; sources fail over to them within one keepalive interval.`);
    }
    return { warnings, blocking, eligibleAfter: others.length, capacityAfter: null };
  }
  if (node.role === 'importer') {
    const { rows } = await db().query('SELECT name FROM integrations WHERE importer_id = $1 AND enabled ORDER BY name', [node.id]);
    if (rows.length) warnings.push(`Imports pause for ${rows.map((x) => x.name).join(', ')}. Nothing is lost while the platforms still hold the data: the importer catches up from its saved position when it is back. Reassign them to another import server to keep importing.`);
    return { warnings, blocking, eligibleAfter: null, capacityAfter: null };
  }
  if (node.role === 'reviewer') {
    warnings.push('Auden Oversight stops reading calls from this console until it is back in service. Recording is not affected.');
    return { warnings, blocking, eligibleAfter: null, capacityAfter: null };
  }
  if (roles.canTranscribe(node.role)) {
    const others = nodes.filter((n) => roles.canTranscribe(n.role) && n.id !== node.id && n.enabled && n.mode === 'active' && isOnline(n));
    warnings.push(`${node.role === 'oversight' ? 'Auden Oversight stops reading calls for review and taking new transcription jobs. ' : ''}${others.length
      ? 'Calls already being transcribed finish. Other Auden Oversight servers take the rest.'
      : 'No other server takes transcription jobs. Calls are still archived and can be searched. Their transcripts are added when a server is back.'} Recording is not affected.`);
    return { warnings, blocking, eligibleAfter: others.length, capacityAfter: null };
  }
  const group = groups.find((g) => g.id === node.group_id);
  if (!group) {
    warnings.push('This logger is not in a recording group — calls sent to it directly by an SBC will be refused (503) and must fail over at the SBC.');
    return { warnings, blocking, eligibleAfter: null, capacityAfter: null };
  }
  const others = nodes.filter((n) => n.group_id === group.id && n.id !== node.id && eligible(n));
  const capacityAfter = others.reduce((s, n) => s + (limit(n) - calls(n)), 0);
  const srcNames = sources.filter((s) => s.group_id === group.id).map((s) => s.name);
  if (!others.length) {
    blocking = true;
    warnings.push(`No other logger in "${group.name}" can take calls: NEW CALLS FROM ${srcNames.join(', ') || 'its sources'} WILL NOT BE RECORDED while it is drained.`);
  } else if (others.length < group.min_active_loggers) {
    blocking = true;
    warnings.push(`"${group.name}" would have ${others.length} active logger(s), below its minimum of ${group.min_active_loggers}.`);
  }
  if (group.redundancy === '2n' && others.length < 2) warnings.push(`"${group.name}" is 2N: with fewer than two active loggers, calls are recorded once only (N) during this window.`);
  const groupSources = sources.filter((s) => s.group_id === group.id);
  const hasVrc = groupSources.some((s) => s.type === 'bt_vrcommand');
  const hasBib = groupSources.some((s) => s.type === 'cisco_cucm');
  const onlyVrc = hasVrc && groupSources.every((s) => s.type === 'bt_vrcommand');
  const live = (node.status || {}).liveCalls || [];
  let vrcCalls = live.filter((c) => c.kind === 'vrcommand').length;
  let bibCalls = live.filter((c) => c.kind === 'cisco').length;
  let sipCalls = live.filter((c) => c.kind !== 'cisco' && c.kind !== 'vrcommand').length;
  if (calls(node) && !live.length) {
    if (onlyVrc) vrcCalls = calls(node);
    else sipCalls = calls(node);
  }
  if (calls(node)) {
    if (opts.moveCalls) {
      if (sipCalls) {
        warnings.push(others.length
          ? `${sipCalls} SIPREC call(s) in progress will be moved to other loggers without a gap: each is recorded here until the source sends it to the new logger, so the call is archived in two linked parts. A source that refuses the move keeps recording here; the logger then waits for those calls to end.`
          : `No other logger can take the ${sipCalls} SIPREC call(s) in progress, so they keep recording here until they end.`);
        if (others.length && capacityAfter < sipCalls) warnings.push(`The other loggers have room for ${capacityAfter} more call(s), fewer than the ${sipCalls} to move: the rest stay here until there is room or they end.`);
      }
      if (bibCalls) warnings.push(`${bibCalls} Cisco BiB call(s) cannot be moved and keep recording here until they end.`);
    } else {
      warnings.push(`${calls(node)} call(s) in progress keep recording on this logger until they end${group.redundancy === '2n' ? ' (2N: their second copy is on another logger)' : ''}. Trading lines can stay up all day: choose "move calls" to empty the logger now.${hasBib ? ' Cisco BiB calls cannot be moved until the JTAPI controller is available.' : ''}`);
    }
  }
  if (hasVrc) {
    const handed = vrcCalls
      ? ` ${vrcCalls} IPTrade call(s) recording here ${vrcCalls === 1 ? 'is' : 'are'} kept up to this moment and the turret continues ${vrcCalls === 1 ? 'it' : 'them'} through its next recorder.`
      : '';
    warnings.push(opts.moveCalls
      ? `IPTrade control sessions are closed.${handed} A turret using this logger only as a reserve is disconnected, so a failover does not land here.`
      : `New IPTrade connections are closed, and a turret using this logger only as a reserve is disconnected so a failover does not land here.${vrcCalls ? ` Those ${vrcCalls} call(s) finish here until you choose "move calls".` : ''}`);
  }
  if (others.length) warnings.push(`${others.length} logger(s) stay in service with room for ${capacityAfter} more call(s).`);
  return { warnings, blocking, eligibleAfter: others.length, capacityAfter };
}

/**
 * @param {boolean} [moveCalls]  draining a logger: routers move its SIPREC calls in progress to other loggers
 *                                (planned, make-before-break) instead of waiting for them to end
 */
async function setRecorderMode(c, { recorder, mode, reason, user, ip, system = false, moveCalls }) {
  const move = mode === 'active' ? false : (moveCalls === undefined ? !!recorder.drain_move : !!moveCalls) && recorder.role === 'logger';
  await c.query('UPDATE recorders SET mode = $2, mode_reason = $3, mode_set_by = $4, mode_set_at = now(), drain_move = $5 WHERE id = $1',
    [recorder.id, mode, reason || null, user ? user.id : null, move]);
  await audit.record({ user: system ? null : user, ip, action: `topology.${recorder.role}-mode`, targetType: 'recorder', targetId: recorder.id,
    details: { name: recorder.name, from: recorder.mode, to: mode, reason: reason || null, ...(move ? { moveCalls: true } : {}) } }, c);
}

/**
 * Routers must not share a machine with loggers (losing that host would take the entry point and its loggers down
 * together), and two routers on one machine give no router redundancy. Hosts are compared by the hostname each node
 * reports; nodes that have not reported one yet are compared by the address the console sees their heartbeats from.
 */
/** Loggers whose RTP port range holds fewer calls than their session limit (the port range then decides). */
function portWarnings(nodes) {
  return nodes.filter((n) => n.role === 'logger' && n.enabled && (n.status || {}).portCapacity && n.status.portCapacity < consoleLimit(n))
    .map((n) => {
      const want = consoleLimit(n);
      const by = Number(n.group_max_calls) === want && want < Number(n.max_sessions) ? 'its pool\'s calls-per-logger setting' : 'its own limit';
      return { id: n.id, name: n.name, portCapacity: n.status.portCapacity, maxSessions: want,
        message: `${n.name}: its audio port range (${n.status.rtpPorts || '?'}) holds only ${n.status.portCapacity} calls, below ${by} of ${want}. Widen the range to at least ${want * 4} ports, or lower the limit.` };
    });
}

function colocation(nodes) {
  const live = nodes.filter((n) => n.enabled && ['router', 'logger'].includes(n.role) && n.status);
  const hostOf = (n) => (n.status.hostname ? `host ${String(n.status.hostname).toLowerCase()}` : n.status.address ? `address ${n.status.address}` : null);
  const byHost = new Map();
  for (const n of live) {
    const h = hostOf(n);
    if (!h) continue;
    if (!byHost.has(h)) byHost.set(h, []);
    byHost.get(h).push(n);
  }
  const out = [];
  for (const [host, list] of byHost) {
    const routers = list.filter((n) => n.role === 'router');
    const loggers = list.filter((n) => n.role === 'logger');
    if (!routers.length) continue;
    const label = host.replace(/^host /, '').replace(/^address /, 'the machine at ');
    if (loggers.length) {
      out.push({ host, kind: 'router-with-logger', routers: routers.map((n) => n.name), loggers: loggers.map((n) => n.name),
        message: `${routers.map((n) => n.name).join(', ')} run${routers.length === 1 ? 's' : ''} on ${label} with logger(s) ${loggers.map((n) => n.name).join(', ')}. Losing or patching that machine takes the recording entry point down with its loggers: run routers on their own servers.` });
    }
    if (routers.length > 1) {
      out.push({ host, kind: 'routers-together', routers: routers.map((n) => n.name), loggers: [],
        message: `Routers ${routers.map((n) => n.name).join(' and ')} share ${label}, so there is no router redundancy if it fails: put each router on its own server.` });
    }
  }
  return out;
}

/** Called on every heartbeat: a draining node becomes "maintenance" once it holds nothing. */
async function onHeartbeat(recorder, status) {
  if (recorder.mode !== 'draining') return recorder.mode;
  const empty = recorder.role === 'router' || (Number(status.activeCalls) === 0 && Number(status.spoolSessions) === 0);
  if (!empty) return 'draining';
  await tx((c) => setRecorderMode(c, { recorder, mode: 'maintenance', reason: recorder.mode_reason, system: true }));
  return 'maintenance';
}

/**
 * Integrations a router takes calls from. Dedicated (integrations assigned): those only. Shared (none assigned):
 * every integration. Shared routers keep accepting an integration that has its own routers, so moving it onto
 * them never drops a call: the PBX / SBC decides which routers it sends to.
 * @returns {Promise<{dedicated:boolean, ids:Set<number>|null}>}  ids null = every integration
 */
async function routerScope(routerId, c = db()) {
  const { rows: own } = await c.query('SELECT integration_id FROM router_integrations WHERE router_id = $1', [routerId]);
  if (own.length) return { dedicated: true, ids: new Set(own.map((x) => Number(x.integration_id))) };
  return { dedicated: false, ids: null };
}

/**
 * The routers an integration's PBX / SBC should send to: its own routers once one of them has connected, otherwise
 * the shared routers (plus its own routers that are registered but not installed yet, marked pending).
 */
async function routersFor(integrationId, c = db()) {
  const iid = Number(integrationId);
  const { rows } = await c.query(
    `SELECT r.id, r.name, r.mode, r.enabled, r.last_seen_at, r.status,
            (SELECT COALESCE(json_agg(json_build_object('id', i.id, 'name', i.name) ORDER BY i.name), '[]'::json)
               FROM router_integrations x JOIN integrations i ON i.id = x.integration_id WHERE x.router_id = r.id) AS ints
     FROM recorders r WHERE r.role = 'router' ORDER BY r.name`,
  );
  const own = rows.filter((r) => r.ints.some((i) => Number(i.id) === iid));
  const list = own.some((r) => r.last_seen_at) ? own : [...own, ...rows.filter((r) => !r.ints.length)];
  return list.map((r) => ({
    id: r.id, name: r.name, mode: r.mode, enabled: r.enabled, online: isOnline(r),
    dedicated: own.includes(r), pending: own.includes(r) && !r.last_seen_at,
    alsoServes: r.ints.filter((i) => Number(i.id) !== iid),
    sipAddress: (r.status || {}).sipAddress || null, vrcListening: (r.status || {}).vrcListening || null,
  }));
}

/**
 * The recording group an integration is in and that group's loggers (with what they are doing now), or null.
 */
async function loggersFor(integrationId, c = db()) {
  const { rows: [g] } = await c.query(
    `SELECT g.id, g.name, g.redundancy, g.min_active_loggers, g.max_calls_per_logger, o.name AS org_unit_name
     FROM recording_group_sources s JOIN recording_groups g ON g.id = s.group_id JOIN org_units o ON o.id = g.org_unit_id
     WHERE s.integration_id = $1`, [integrationId],
  );
  if (!g) return null;
  const { rows } = await c.query(
    `SELECT r.id, r.name, r.role, r.enabled, r.mode, r.mode_reason, r.max_sessions, r.last_seen_at, r.status, g.max_calls_per_logger AS group_max_calls
     FROM recorders r JOIN recording_groups g ON g.id = r.group_id WHERE r.group_id = $1 AND r.role = 'logger' ORDER BY r.name`, [g.id],
  );
  const { rows: others } = await c.query(
    'SELECT i.id, i.name FROM recording_group_sources s JOIN integrations i ON i.id = s.integration_id WHERE s.group_id = $1 AND i.id <> $2 ORDER BY i.name', [g.id, integrationId],
  );
  const loggers = rows.map((n) => ({
    id: n.id, name: n.name, enabled: n.enabled, mode: n.mode, modeReason: n.mode_reason, online: isOnline(n), lastSeenAt: n.last_seen_at,
    activeCalls: calls(n), callLimit: Number.isFinite(limit(n)) ? limit(n) : consoleLimit(n), sipAddress: (n.status || {}).sipAddress || null,
    spoolSessions: spool(n), eligible: eligible(n),
  }));
  return { group: { ...g, alsoRecords: others }, loggers, inService: loggers.filter((l) => l.eligible).length };
}

/**
 * Router allocation for the whole estate in one read.
 *  - servesIntegration: the router accepts that integration's calls (shared: all; dedicated: its own)
 *  - usesRouter: the router is one the integration's PBX / SBC should send to (its own routers if it has any,
 *    otherwise the shared routers). Health, alerts and drain checks go by this.
 * @param {object[]} routers  router nodes (recorders rows)
 */
async function routerAllocation(routers, c = db()) {
  const { rows: links } = await c.query('SELECT router_id, integration_id FROM router_integrations');
  const assigned = new Map(routers.map((r) => [Number(r.id), []]));
  for (const l of links) if (assigned.has(Number(l.router_id))) assigned.get(Number(l.router_id)).push(Number(l.integration_id));
  // integrations that use their own routers: once one of them has connected (until then, the shared routers)
  const seen = new Set(routers.filter((r) => r.last_seen_at).map((r) => Number(r.id)));
  const hasOwn = new Set(links.filter((l) => seen.has(Number(l.router_id))).map((l) => Number(l.integration_id)));
  const servesIntegration = (routerId, integrationId) => {
    const own = assigned.get(Number(routerId)) || [];
    return own.length ? own.includes(Number(integrationId)) : true;
  };
  const usesRouter = (routerId, integrationId) => {
    const own = assigned.get(Number(routerId)) || [];
    return hasOwn.has(Number(integrationId)) ? own.includes(Number(integrationId)) : !own.length;
  };
  return { assigned, servesIntegration, usesRouter };
}

/**
 * What a router needs: which loggers may take new calls per group, and which source addresses belong to which
 * group, limited to the integrations this router takes calls from.
 */
async function placementView(log, routerId = null) {
  const { groups, sources: allSources, nodes } = await loadAll();
  const scope = routerId == null ? null : await routerScope(routerId);
  const sources = scope && scope.ids ? allSources.filter((s) => scope.ids.has(Number(s.integration_id))) : allSources;
  const { rows: eps } = await db().query(
    `SELECT e.id, e.integration_id, e.address, e.mode FROM integration_endpoints e
     JOIN recording_group_sources s ON s.integration_id = e.integration_id WHERE e.enabled`,
  );
  const { rows: legacy } = await db().query('SELECT group_id, integration_id, endpoint_id, address, resolved FROM source_admission_legacy');
  const allRouters = nodes.filter((n) => n.role === 'router');
  // groups that hold an IPTrade source this router may forward
  const vrcGroups = new Set(sources.filter((s) => s.type === 'bt_vrcommand').map((s) => s.group_id));
  const sourceMap = [];
  const pendingSources = [];
  for (const s of sources) {
    // the IPTrade recorder API is not SIP: the router forwards that TCP session itself, so it is not placed as a SIP call
    if (!require('./integration-types').viaRouter(s.type)) continue;
    for (const e of eps.filter((x) => x.integration_id === s.integration_id)) {
      const addrs = await resolveAddresses([e.address], log);
      // PBXs, SBCs and CUCM nodes are maintained on those systems. Their calls are recorded either way.
      for (const a of addrs) {
        const grandfathered = legacy.some((x) => x.group_id === s.group_id && x.integration_id === s.integration_id &&
          x.endpoint_id === e.id && x.address === e.address && Array.isArray(x.resolved) && x.resolved.includes(a));
        const loggers = nodes.filter((n) => n.group_id === s.group_id && n.role === 'logger' && n.enabled &&
          (n.mode === 'active' || (n.mode === 'draining' && calls(n) > 0)) && (n.status || {}).sipAddress);
        const routers = allRouters.filter((n) => n.enabled);
        const blockers = grandfathered ? [] : sourceAdmission.blockers(a, loggers, routers, isOnline);
        if (!blockers.length) {
          sourceMap.push({ match: a, integrationId: s.integration_id, groupId: s.group_id, maintenance: false,
            ...(grandfathered ? {} : { sourceAdmission: 1 }) });
        } else {
          pendingSources.push({ match: a, integrationId: s.integration_id, groupId: s.group_id, name: s.name, blockers });
        }
      }
    }
  }
  return {
    generatedAt: new Date().toISOString(),
    groups: groups.map((g) => ({
      id: g.id, name: g.name, redundancy: g.redundancy,
      // that may take NEW calls (enabled, active). Not filtered on a fresh heartbeat or on room: a router that hears
      // from a logger itself (X-Rec-Load, every 2 s) knows better than a heartbeat a busy console could not take in
      // time. online: what the console last heard; the router falls back on it when it has nothing fresher.
      // IPTrade: the turret connects to a router, and the router forwards the control session to one of these loggers
      vrcLoggers: nodes.filter((n) => vrcGroups.has(g.id) && n.group_id === g.id && n.role === 'logger' && n.enabled && vrcListeners(n).length)
        .flatMap((n) => vrcListeners(n).map((address) => ({
          id: n.id, name: n.name, address, acceptPort: Number(String(address).split(':').pop()) || 0,
          orgUnitId: n.org_unit_id, activeCalls: calls(n), maxSessions: Number.isFinite(limit(n)) ? limit(n) : consoleLimit(n) || null,
          online: isOnline(n), mode: n.mode,
        }))),
      loggers: nodes.filter((n) => n.group_id === g.id && n.role === 'logger' && n.enabled && n.mode === 'active' && (n.status || {}).sipAddress)
        // statusAgeMs: how old activeCalls is, so a router can add the calls it placed since then
        .map((n) => ({ id: n.id, name: n.name, address: n.status.sipAddress, activeCalls: calls(n), maxSessions: limit(n), online: isOnline(n),
          statusAgeMs: Math.max(0, Date.now() - new Date(n.last_seen_at).getTime()) })),
      // every logger, for affinity (e.g. a Cisco far-end leg must follow its near-end leg even to a draining logger)
      members: nodes.filter((n) => n.group_id === g.id && n.role === 'logger' && n.enabled && (n.status || {}).sipAddress)
        .map((n) => ({ id: n.id, name: n.name, address: n.status.sipAddress, mode: n.mode, online: isOnline(n),
          // drained with "move calls": routers move its SIPREC calls in progress to the loggers above
          ...(n.mode !== 'active' && n.drain_move && isOnline(n) && calls(n) > 0 ? { evacuate: true } : {}) })),
    })),
    sources: sourceMap,
    pendingSources,
  };
}

/** Starts and ends scheduled maintenance windows. */
async function runWindows(log) {
  const { rows: due } = await db().query(
    `SELECT * FROM maintenance_windows WHERE (status = 'scheduled' AND starts_at <= now()) OR (status = 'active' AND ends_at <= now())`,
  );
  for (const w of due) {
    const starting = w.status === 'scheduled';
    await tx(async (c) => {
      if (w.target_type === 'recorder') {
        const { rows: [r] } = await c.query('SELECT * FROM recorders WHERE id = $1', [w.target_id]);
        if (r) {
          if (starting && r.mode === 'active') await setRecorderMode(c, { recorder: r, mode: 'draining', reason: `scheduled window: ${w.reason}`, system: true, moveCalls: r.role === 'logger' });
          if (!starting && r.mode !== 'active') {
            if (isOnline(r)) await setRecorderMode(c, { recorder: r, mode: 'active', reason: 'scheduled window ended', system: true });
            else log.warn({ recorder: r.name }, 'maintenance window ended but the node is offline — left in maintenance');
          }
        }
      } else {
        const { rows: [ep] } = await c.query('SELECT i.type FROM integration_endpoints e JOIN integrations i ON i.id = e.integration_id WHERE e.id = $1', [w.target_id]);
        if (ep && !require('./integration-types').isRecordingSource(ep.type)) {
          await c.query(`UPDATE integration_endpoints SET mode = $2, mode_reason = $3, mode_set_at = now(), updated_at = now() WHERE id = $1`,
            [w.target_id, starting ? 'maintenance' : 'active', starting ? `scheduled window: ${w.reason}` : null]);
        }
      }
      await c.query('UPDATE maintenance_windows SET status = $2 WHERE id = $1', [w.id, starting ? 'active' : 'done']);
      await audit.record({ user: null, action: starting ? 'topology.window-started' : 'topology.window-ended', targetType: w.target_type, targetId: w.target_id,
        details: { windowId: w.id, reason: w.reason } }, c);
    });
    log.info({ window: w.id, target: `${w.target_type}:${w.target_id}`, starting }, 'maintenance window');
  }
}

module.exports = { FRESH_MS, isOnline, loadAll, impact, setRecorderMode, onHeartbeat, placementView, routerScope, routersFor, routerAllocation, loggersFor, runWindows, resolveAddresses, eligible, colocation, portWarnings, limit, consoleLimit, limitSource, routerPeerAddresses, sourceSyncAvailable };
