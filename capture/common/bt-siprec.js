'use strict';
/**
 * SIPREC vendor-extension metadata, and BT IPTrade (TradeSense turrets and TPO) in particular.
 *
 * RFC 7865 lets a recording client add its own elements to <group>, <session>, <participant>,
 * <participantsessionassoc> and the rest. IPTrade puts an <iptrademetadata> block in them
 * (namespace http://iptrade/iptradeCallRecording): UserID and TurretID on the group; CallID, CallType,
 * DeviceID, CTIOnly, Test, BridgeID, CallAlertFrom/To, SIPCallDirection, Slot, CallRef, TalkState, Suid,
 * TurretID and CallState on each session; isCallingParty on each participant-session association.
 *
 * The logger keeps all of it, not only the fields known today:
 *   snapshot(recordingData)  every extension field of one metadata body (INVITE, UPDATE or BYE), any vendor
 *   merge(state, snap, ...)  folds snapshots into the call's state, with a history of what changed and when.
 *                            In mixed mode one recording holds several calls ("sessions") that come and go.
 * The console reads that state (summarize) for the call metadata, search and display.
 */

/** RFC 7865 elements; anything else under a metadata element is a vendor extension. */
const STANDARD = new Set(['associate-time', 'disassociate-time', 'start-time', 'stop-time', 'group-ref', 'sipsessionid', 'label',
  'nameid', 'name', 'send', 'recv', 'content-type', 'datamode', 'callData'.toLowerCase()]);
const HISTORY_MAX = 200;
const SESSIONS_MAX = 200;

const local = (name) => String(name).replace(/^.*:/, '');
const textOf = (v) => {
  const x = Array.isArray(v) ? v[0] : v;
  if (x == null) return null;
  if (typeof x === 'string') return x.trim();
  if (typeof x === 'object' && typeof x._ === 'string') return x._.trim();
  if (typeof x === 'object' && !Object.keys(x).some((k) => k !== '$')) return '';
  return null;
};
const attrs = (node) => (node && typeof node === 'object' && node.$) || {};
const children = (node, name) => {
  if (!node || typeof node !== 'object') return [];
  const out = [];
  for (const k of Object.keys(node)) if (k !== '$' && k !== '_' && local(k).toLowerCase() === name.toLowerCase()) out.push(...[].concat(node[k]));
  return out;
};
const childText = (node, name) => { const c = children(node, name); return c.length ? textOf(c[0]) : null; };

/**
 * Vendor fields of one element: each non-standard child is either a value (<x:Field>v</x:Field>) or a block of
 * values (<iptrademetadata><iptrade:CallID>…</…></iptrademetadata>), flattened to { Field: value }.
 * An attribute on a value is kept as Field@attr (e.g. CallRef@added). Nested blocks deeper than one level are
 * kept as JSON text so nothing is dropped.
 */
function extFields(node) {
  const out = {};
  if (!node || typeof node !== 'object') return out;
  const put = (k, v) => { if (v !== null && v !== undefined) out[k] = String(v).slice(0, 500); };
  for (const k of Object.keys(node)) {
    if (k === '$' || k === '_' || STANDARD.has(local(k).toLowerCase())) continue;
    for (const v of [].concat(node[k])) {
      const t = textOf(v);
      if (t !== null) { // a plain value
        put(local(k), t);
        for (const [a, av] of Object.entries(attrs(v))) if (!/^xmlns/.test(a)) put(`${local(k)}@${local(a)}`, av);
        continue;
      }
      for (const ck of Object.keys(v)) { // a block of values
        if (ck === '$' || ck === '_') continue;
        for (const cv of [].concat(v[ck])) {
          const ct = textOf(cv);
          put(local(ck), ct !== null ? ct : JSON.stringify(cv));
          if (ct !== null) for (const [a, av] of Object.entries(attrs(cv))) if (!/^xmlns/.test(a)) put(`${local(ck)}@${local(a)}`, av);
        }
      }
    }
  }
  return out;
}

/** Namespaces declared anywhere in the document (prefix → URI), used to name the vendor. */
function namespaces(node, out = new Set(), depth = 0) {
  if (!node || typeof node !== 'object' || depth > 6) return out;
  for (const [a, v] of Object.entries(attrs(node))) if (/^xmlns/.test(a)) out.add(String(v));
  for (const k of Object.keys(node)) if (k !== '$' && k !== '_') for (const c of [].concat(node[k])) namespaces(c, out, depth + 1);
  return out;
}

/**
 * Everything a metadata body says, as plain data.
 * @param {object} recordingData  xml2js result of the rs-metadata body (lib/payload-parser.js)
 */
function snapshot(recordingData) {
  if (!recordingData || typeof recordingData !== 'object') return null;
  const rootKey = Object.keys(recordingData).find((k) => local(k) === 'recording');
  const rec = rootKey && recordingData[rootKey];
  if (!rec || typeof rec !== 'object') return null;
  const ns = [...namespaces(rec)];
  const vendor = ns.some((u) => /iptrade/i.test(u)) ? 'iptrade' : (ns.find((u) => !/urn:ietf:params:xml:ns:recording/i.test(u)) || null);
  const snap = {
    vendor,
    datamode: childText(rec, 'datamode'),
    groups: children(rec, 'group').map((g) => ({ id: attrs(g).group_id || null, associate: childText(g, 'associate-time'), fields: extFields(g) })),
    sessions: children(rec, 'session').map((s) => ({
      id: attrs(s).session_id || null, groupRef: childText(s, 'group-ref'), start: childText(s, 'start-time'), stop: childText(s, 'stop-time'),
      sipSessionId: childText(s, 'sipSessionID'), fields: extFields(s),
    })),
    participants: children(rec, 'participant').map((p) => {
      const n = children(p, 'nameID')[0];
      return { id: attrs(p).participant_id || null, aor: n ? attrs(n).aor || null : null, name: n ? childText(n, 'name') : null, fields: extFields(p) };
    }),
    streams: children(rec, 'stream').map((s) => ({ id: attrs(s).stream_id || null, sessionId: attrs(s).session_id || null, label: childText(s, 'label') })),
    sessionAssoc: children(rec, 'sessionrecordingassoc').map((a) => ({ sessionId: attrs(a).session_id || null, associate: childText(a, 'associate-time'), disassociate: childText(a, 'disassociate-time') })),
    partAssoc: children(rec, 'participantsessionassoc').map((a) => ({
      participantId: attrs(a).participant_id || null, sessionId: attrs(a).session_id || null,
      associate: childText(a, 'associate-time'), disassociate: childText(a, 'disassociate-time'), fields: extFields(a),
    })),
    streamAssoc: children(rec, 'participantstreamassoc').map((a) => ({
      participantId: attrs(a).participant_id || null, send: children(a, 'send').map(textOf).filter(Boolean), recv: children(a, 'recv').map(textOf).filter(Boolean),
    })),
  };
  return snap;
}

/** True when a snapshot carries any vendor extension field. */
const hasExtensions = (snap) => !!snap && [...snap.groups, ...snap.sessions, ...snap.participants, ...snap.partAssoc].some((x) => Object.keys(x.fields || {}).length);

/**
 * Folds a snapshot into the call's state. Values are only ever added or replaced (a partial UPDATE or a BYE that
 * leaves a field out does not clear it); every change is added to the history with its time and the SIP method.
 * @param {object|null} state  the call's state so far (null for the first body)
 * @param {object} snap  snapshot()
 * @param {{atMs:number, method:string}} at  ms since the recording started, and INVITE / UPDATE / BYE / CANCEL
 * @returns {{state:object, changed:boolean}}
 */
function merge(state, snap, { atMs = 0, method = 'INVITE' } = {}) {
  const st = state || { vendor: null, group: { id: null, fields: {} }, sessions: [], participants: [], history: [], historyOmitted: 0 };
  if (!snap) return { state: st, changed: false };
  if (snap.vendor && !st.vendor) st.vendor = snap.vendor;
  const changes = [];
  const set = (target, where, key, value) => {
    if (value === null || value === undefined || value === '') return;
    const v = String(value).slice(0, 500);
    if (target[key] === v) return;
    if (state) changes.push({ in: where, field: key, from: target[key] === undefined ? null : target[key], to: v });
    target[key] = v;
  };
  const g = snap.groups[0];
  if (g) {
    if (g.id) st.group.id = g.id;
    for (const [k, v] of Object.entries(g.fields)) set(st.group.fields, 'group', k, v);
  }
  const partById = new Map(snap.participants.map((p) => [p.id, p]));
  for (const p of snap.participants) {
    if (!p.id) continue;
    let mine = st.participants.find((x) => x.id === p.id);
    if (!mine) { mine = { id: p.id, aor: null, name: null, fields: {} }; st.participants.push(mine); }
    if (p.aor && mine.aor !== p.aor) mine.aor = p.aor;
    if (p.name && mine.name !== p.name) mine.name = p.name;
    for (const [k, v] of Object.entries(p.fields)) set(mine.fields, `participant ${p.id}`, k, v);
  }
  const sessionOf = (id) => {
    let s = st.sessions.find((x) => x.id === id);
    if (!s && st.sessions.length < SESSIONS_MAX) {
      s = { id, start: null, stop: null, firstAtMs: atMs, lastAtMs: atMs, fields: {}, parties: [] };
      st.sessions.push(s);
      if (state) changes.push({ in: `session ${id}`, field: '(session)', from: null, to: 'added' });
    }
    if (s) s.lastAtMs = atMs;
    return s;
  };
  for (const x of snap.sessions) {
    if (!x.id) continue;
    const s = sessionOf(x.id);
    if (!s) continue;
    if (x.start && !s.start) s.start = x.start;
    if (x.stop && s.stop !== x.stop) { if (state) changes.push({ in: `session ${x.id}`, field: '(stopped)', from: s.stop, to: x.stop }); s.stop = x.stop; }
    for (const [k, v] of Object.entries(x.fields)) set(s.fields, `session ${x.id}`, k, v);
  }
  for (const a of snap.sessionAssoc) {
    const s = a.sessionId && st.sessions.find((x) => x.id === a.sessionId);
    if (s && a.disassociate && !s.stop) s.stop = a.disassociate;
  }
  for (const a of snap.partAssoc) {
    if (!a.sessionId || !a.participantId) continue;
    const s = sessionOf(a.sessionId);
    if (!s) continue;
    let party = s.parties.find((x) => x.participantId === a.participantId);
    if (!party) { party = { participantId: a.participantId, aor: null, name: null, associate: null, disassociate: null, fields: {} }; s.parties.push(party); }
    const p = partById.get(a.participantId) || st.participants.find((x) => x.id === a.participantId);
    if (p && p.aor) party.aor = p.aor;
    if (p && p.name) party.name = p.name;
    if (a.associate && !party.associate) party.associate = a.associate;
    if (a.disassociate && party.disassociate !== a.disassociate) party.disassociate = a.disassociate;
    for (const [k, v] of Object.entries(a.fields)) set(party.fields, `session ${a.sessionId} party ${a.participantId}`, k, v);
  }
  if (changes.length) {
    if (st.history.length < HISTORY_MAX) st.history.push({ atMs, method, changes: changes.slice(0, 30) });
    else st.historyOmitted++;
  }
  return { state: st, changed: changes.length > 0 };
}

// ------------------------------------------------------------------ BT IPTrade field meanings (FID SIPRec API)

const DEVICE = { 0: 'Handset 1', 5: 'Handset 1', 1: 'Handset 2', 4: 'Handset 2', 7: 'Headset', 8: 'Microphone 1', 9: 'Microphone 2',
  10: 'Loudspeaker 1', 11: 'Loudspeaker 2', 4294967295: 'No device' };
const CALL_TYPE = { 0: 'DDI', 1: 'Private wire', 2: 'Intercom', 3: 'Net broadcast' };
const TALK_STATE = { 0: 'Idle', 1: 'Public', 2: 'Exclusive', 3: 'Unknown (after TPO hot backup)' };
const DIRECTION = { 0: 'Outgoing', 1: 'Incoming', 2: 'Internal (direct intercom)' };
const CALL_STATE = { 0: 'No call state indication', 1: 'Established' };
const YES_NO = { 0: 'No', 1: 'Yes', false: 'No', true: 'Yes' };

/** A field by name, ignoring case (IPTrade writes TalkState and Talkstate, CallRef and Callref). */
const pick = (fields, name) => {
  if (!fields) return null;
  const k = Object.keys(fields).find((x) => x.toLowerCase() === name.toLowerCase());
  return k === undefined ? null : fields[k];
};
const decode = (table, v) => (v === null || v === undefined || v === '' ? null : (table[String(v).trim()] || `code ${v}`));
const uniq = (list) => [...new Set(list.filter((x) => x !== null && x !== undefined && x !== ''))];

/** Each session (call) of a BT recording, with the IPTrade codes decoded. */
/**
 * The intercom group of each intercom session (CallType 2). The FID has no field for it: a group intercom (an
 * "intercom place" on the TPO, e.g. 9000) appears as a party of every member's session — sip:9000@… "Intercom 9000"
 * — while the member is the calling party. So the group is a non-calling party of an intercom session that is
 * either shared by two or more intercom sessions of the recording, or named as an intercom / group. A direct intercom
 * (one turret to another) has neither, and gets none.
 * @returns {Map<string, {number:string|null, name:string|null, aor:string}>} session id → group
 */
function intercomGroups(state) {
  const sessions = ((state && state.sessions) || []).filter((s) => String(pick(s.fields, 'CallType')) === '2');
  const others = (s) => (s.parties || []).filter((p) => p.aor && String(pick(p.fields, 'isCallingParty')).toLowerCase() !== 'true');
  const count = new Map();
  for (const s of sessions) for (const aor of new Set(others(s).map((p) => p.aor.toLowerCase()))) count.set(aor, (count.get(aor) || 0) + 1);
  const out = new Map();
  for (const s of sessions) {
    const g = others(s).find((p) => count.get(p.aor.toLowerCase()) > 1 || /\b(intercom|group)\b/i.test(p.name || ''));
    if (g) out.set(s.id, { number: (/^(?:sips?:)?([^@;>]+)/i.exec(g.aor) || [])[1] || null, name: g.name || null, aor: g.aor });
  }
  return out;
}
const groupText = (g) => (g ? (g.name && g.number && !g.name.includes(g.number) ? `${g.name} (${g.number})` : g.name || g.number) : null);

function btSessions(state) {
  const groups = intercomGroups(state);
  return ((state && state.sessions) || []).map((s) => {
    const f = s.fields || {};
    const callRef = pick(f, 'CallRef');
    const ig = groups.get(s.id) || null;
    return {
      intercomGroup: ig ? ig.number : null, intercomGroupText: groupText(ig),
      sessionId: s.id, start: s.start, stop: s.stop, firstAtMs: s.firstAtMs, lastAtMs: s.lastAtMs,
      callId: pick(f, 'CallID'), callType: pick(f, 'CallType'), callTypeText: decode(CALL_TYPE, pick(f, 'CallType')),
      deviceId: pick(f, 'DeviceID'), deviceText: decode(DEVICE, pick(f, 'DeviceID')),
      direction: pick(f, 'SIPCallDirection'), directionText: decode(DIRECTION, pick(f, 'SIPCallDirection')),
      slot: pick(f, 'Slot'), callRef, callRefAdded: pick(f, 'CallRef@added'),
      talkState: pick(f, 'TalkState'), talkStateText: decode(TALK_STATE, pick(f, 'TalkState')),
      suid: pick(f, 'Suid'), turretId: pick(f, 'TurretID'), bridgeId: pick(f, 'BridgeID'),
      callState: pick(f, 'CallState'), callStateText: decode(CALL_STATE, pick(f, 'CallState')),
      ctiOnly: decode(YES_NO, pick(f, 'CTIOnly')), test: decode(YES_NO, pick(f, 'Test')),
      callAlertFrom: pick(f, 'CallAlertFrom'), callAlertTo: pick(f, 'CallAlertTo'),
      parties: (s.parties || []).map((p) => ({ aor: p.aor, name: p.name, calling: pick(p.fields, 'isCallingParty'), associate: p.associate, disassociate: p.disassociate })),
      fields: f, // everything as received, including fields added to the API later
    };
  });
}

/**
 * Flat summary for the call metadata and search (bt_* fields), from the logger's state.
 * @param {object} state  merge() state
 * @param {{mode?:string}} [o]
 */
function summarize(state, o = {}) {
  if (!state || state.vendor !== 'iptrade') return null;
  const g = state.group.fields || {};
  const sessions = btSessions(state);
  const join = (key) => uniq(sessions.map((s) => s[key])).join(', ') || null;
  const first = sessions[0] || {};
  return {
    bt_mode: o.mode || (sessions.length > 1 ? 'mixed' : null),
    bt_user_id: pick(g, 'UserID'),
    bt_turret_id: pick(g, 'TurretID') || join('turretId'),
    bt_call_id: first.callId || null,
    bt_call_ids: join('callId'),
    bt_call_types: join('callTypeText'),
    bt_devices: join('deviceText'),
    bt_directions: join('directionText'),
    bt_slots: join('slot'),
    bt_call_refs: join('callRef'),
    bt_talk_states: join('talkStateText'),
    bt_logins: join('suid'),
    bt_bridge_ids: join('bridgeId'),
    bt_call_states: join('callStateText'),
    bt_cti_only: join('ctiOnly'),
    bt_test_call: join('test'),
    // group intercom: the intercom place(s) in this recording, e.g. "Intercom 9000" (see intercomGroups)
    bt_intercom_groups: join('intercomGroupText'),
    bt_call_alerts: uniq(sessions.map((s) => (s.callAlertFrom || s.callAlertTo ? `${s.callAlertFrom || '?'} → ${s.callAlertTo || '?'}` : null))).join(', ') || null,
    bt_sessions: sessions.length,
    bt_changes: (state.history || []).length + (state.historyOmitted || 0),
  };
}

/** Identities a BT recording carries: the logged-in user and turret first (they decide whose call it is). */
function identities(state) {
  if (!state || state.vendor !== 'iptrade') return [];
  const g = state.group.fields || {};
  const out = [];
  const add = (kind, v) => { if (v && !out.some((x) => x.kind === kind && x.value === v)) out.push({ kind, value: String(v) }); };
  add('login', pick(g, 'UserID'));
  for (const s of state.sessions || []) add('login', pick(s.fields, 'Suid'));
  add('turret', pick(g, 'TurretID'));
  for (const s of state.sessions || []) add('turret', pick(s.fields, 'TurretID'));
  return out.slice(0, 12);
}

/** inbound / outbound / internal from the first session that states SIPCallDirection; null if none does. */
function direction(state) {
  for (const s of (state && state.sessions) || []) {
    const d = pick(s.fields, 'SIPCallDirection');
    if (d === '0') return 'outbound';
    if (d === '1') return 'inbound';
    if (d === '2') return 'internal';
  }
  return null;
}

module.exports = { snapshot, merge, hasExtensions, summarize, btSessions, identities, direction, pick, DEVICE, CALL_TYPE, TALK_STATE, DIRECTION, CALL_STATE };
