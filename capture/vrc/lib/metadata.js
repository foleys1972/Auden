'use strict';
/**
 * Turns VRCOMMAND call records into the same IPTrade state the SIPREC path stores,
 * so search, the recording page and identities treat both the same way.
 */
const bt = require('../../common/bt-siprec');

const userOf = (uri) => {
  if (!uri) return null;
  const m = /^(?:sips?:)?([^@;>]+)/i.exec(String(uri).trim());
  return m ? m[1] : null;
};
const sip = (uri) => {
  if (!uri) return null;
  const u = String(uri).trim();
  return /^sips?:/i.test(u) ? u : `sip:${u}`;
};

/** Fields bt.summarize reads. Empty values are left out so they are not stored as the word "null". */
function fields(c) {
  const f = {
    CallID: c.sipCallId, CallType: c.type, DeviceID: c.deviceId, SIPCallDirection: c.direction,
    Slot: c.slot, CallRef: c.callRef, 'CallRef@added': c.callRefAdded, TalkState: c.talk,
    Suid: c.suid, TurretID: c.turretId, BridgeID: c.bridgeId, CallState: c.callState,
    CTIOnly: c.ctiOnly ? '1' : '0',
  };
  return Object.fromEntries(Object.entries(f).filter(([, v]) => v != null && v !== ''));
}

function parties(c) {
  // direction 1 is incoming: the turret is the called party. 0 and 2 (internal) place the turret as the caller.
  const incoming = c.direction === '1';
  return [
    { participantId: 'src', aor: sip(c.srcUri), name: c.srcName, fields: { isCallingParty: incoming ? 'false' : 'true' } },
    { participantId: 'dst', aor: sip(c.dstUri), name: c.dstName, fields: { isCallingParty: incoming ? 'true' : 'false' } },
  ].filter((p) => p.aor);
}

/**
 * @param {{suid:string}} station
 * @param {{calls:object[], history:object[]}} rec
 */
function state(station, rec) {
  const turret = rec.calls.map((c) => c.turretId).find(Boolean) || null;
  return {
    vendor: 'iptrade',
    group: { id: null, fields: { UserID: station.suid, ...(turret ? { TurretID: turret } : {}) } },
    sessions: rec.calls.map((c, i) => ({
      id: c.sipCallId || String(i + 1),
      start: null,
      stop: c.stopped ? new Date().toISOString() : null,
      firstAtMs: c.atMs || 0,
      lastAtMs: c.atMs || 0,
      fields: fields(c),
      parties: parties(c),
    })),
    participants: [],
    history: rec.history || [],
    historyOmitted: 0,
  };
}

/** Who the recording page should show. The turret user is the local party when the call record has no URI. */
function ends(station, rec) {
  const c = rec.calls.find((x) => !x.stopped) || rec.calls[0];
  if (!c) return { local: station.suid, remote: null };
  const src = c.srcName || userOf(c.srcUri);
  const dst = c.dstName || userOf(c.dstUri);
  if (c.direction === '1') return { local: dst || station.suid, remote: src };
  return { local: src || station.suid, remote: dst };
}

/** StopRecording REASON: absent means the call ended; a value means it was held or moved. */
function stopReason(reason) {
  const r = reason == null || reason === '' ? null : String(reason);
  if (r == null) return 'stop';
  if (r === '0' || r === '3' || r === '4') return 'call put on hold';
  if (r === '1') return 'call put on hold for conference';
  if (r === '2') return 'call put on hold for transfer';
  if (r === '5') return 'remote party suspended the call';
  return 'stop';
}

module.exports = { state, ends, stopReason, identities: (st) => bt.identities(st), direction: (st) => bt.direction(st), summarize: bt.summarize };
