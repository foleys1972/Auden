'use strict';
/**
 * A BT IPTrade turret (or TPO) as a SIPREC client, as described in IPTrade's "SIPRec API" FID (v2.14):
 *   - RFC 7865 metadata with an <iptrademetadata> block (namespace http://iptrade/iptradeCallRecording) on the
 *     group (UserID, TurretID), on each session (CallID, CallType, DeviceID, SIPCallDirection, Slot, CallRef,
 *     TalkState, Suid, TurretID, CallState, CTIOnly, Test, BridgeID) and on each participant-session association
 *     (isCallingParty)
 *   - INVITE with "complete" metadata when the call starts; UPDATE with "partial" metadata when it changes
 *     (answered → CallState 1, the call swapped to another handset → DeviceID); BYE with the sessions' stop times
 *   - separated mode: two streams (one per direction) for one call
 *   - mixed mode: ONE stream; a second call joins the same recording channel later (a new <session>, its CallRef
 *     carrying added="<the first call's ref>"), then leaves (its stop-time in an UPDATE)
 * It reuses the SIPREC simulator's transactions and RTP; only the bodies and the call flow differ.
 */
const crypto = require('crypto');
const { SiprecCall } = require('./siprec-call');

const b64id = () => crypto.randomBytes(16).toString('base64');
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
const NS = 'http://iptrade/iptradeCallRecording';

class BtTurretCall extends SiprecCall {
  /**
   * @param {object} o  as SiprecCall, plus
   * @param {{mode:'separated'|'mixed', user:string, turret:string, updateAtMs?:number, joinAtMs?:number, leaveAtMs?:number}} o.bt
   */
  constructor(o) {
    super(o);
    this.bt = { mode: 'separated', updateAtMs: 1500, ...o.bt };
    this.callId = `${crypto.randomBytes(5).toString('hex')}@bt-turret-sim`;
    this.summary.callId = this.callId;
    if (this.bt.mode === 'mixed') this.streams = [this.streams[0]]; // one mixed stream
    this.groupId = b64id();
    const [a, b] = o.participants;
    const now = new Date().toISOString();
    this.sessions = [{
      id: b64id(), callId: `Turret-${o.index}-callId-01`, callType: 0, deviceId: this.bt.device !== undefined ? this.bt.device : 5, direction: 0, slot: '111101', callRef: '2147483660',
      talk: 1, suid: this.bt.user, turret: this.bt.turret, callState: 0, start: now, stop: null,
      parts: [{ id: b64id(), aor: a.aor, name: a.name, calling: true }, { id: b64id(), aor: b.aor, name: b.name, calling: false }],
    }];
    this.streamIds = this.streams.map(() => b64id());
  }

  log(line) { this.o.log(`[bt ${this.bt.mode} ${this.o.index}] ${line}`); }

  inviteHeaders() {
    return super.inviteHeaders().map(([k, v]) => (k === 'User-Agent' ? [k, 'IPTrade Turret 9.5.11 (sim)'] : [k, v]));
  }

  /** The IPTrade metadata document: complete (INVITE), partial (UPDATE) or the BYE form (stop times only). */
  buildMetadata(kind = 'complete') {
    const ipt = (fields) => [`<iptrademetadata xmlns:iptrade="${NS}">`,
      ...Object.entries(fields).filter(([, v]) => v !== null && v !== undefined).map(([k, v]) => (typeof v === 'object'
        ? `  <iptrade:${k} added="${esc(v.added)}">${esc(v.value)}</iptrade:${k}>` : `  <iptrade:${k}>${esc(v)}</iptrade:${k}>`)),
      '</iptrademetadata>'].join('\r\n');
    const out = ['<?xml version="1.0" encoding="UTF-8"?>', '<recording xmlns="urn:ietf:params:xml:ns:recording:1">'];
    if (kind === 'bye') {
      out.push('<datamode>partial</datamode>');
      for (const s of this.sessions) {
        out.push(`<session session_id="${s.id}"><stop-time>${s.stop || new Date().toISOString()}</stop-time></session>`);
        for (const p of s.parts) out.push(`<participantsessionassoc participant_id="${p.id}" session_id="${s.id}"><disassociate-time>${s.stop || new Date().toISOString()}</disassociate-time></participantsessionassoc>`);
      }
      out.push('</recording>', '');
      return out.join('\r\n');
    }
    out.push(`<datamode>${kind}</datamode>`,
      `<group group_id="${this.groupId}"><associate-time>${this.sessions[0].start}</associate-time>${ipt({ UserID: this.bt.user, TurretID: this.bt.turret })}</group>`);
    for (const s of this.sessions) {
      out.push(`<session session_id="${s.id}"><group-ref>${this.groupId}</group-ref>${s.stop ? `<stop-time>${s.stop}</stop-time>` : `<start-time>${s.start}</start-time>`}`,
        ipt({ CallID: s.callId, CallType: s.callType, DeviceID: s.deviceId, CTIOnly: 0, Test: 0, SIPCallDirection: s.direction, Slot: s.slot,
          CallRef: s.callRefAdded ? { value: s.callRef, added: s.callRefAdded } : s.callRef, TalkState: s.talk, Suid: s.suid, TurretID: s.turret, CallState: s.callState }),
        '</session>');
    }
    const parts = this.sessions.flatMap((s) => s.parts);
    for (const p of parts) out.push(`<participant participant_id="${p.id}"><nameID aor="${esc(p.aor)}"><name xml:lang="en">${esc(p.name)}</name></nameID></participant>`);
    this.streams.forEach((st, i) => out.push(`<stream stream_id="${this.streamIds[i]}" session_id="${this.sessions[0].id}"><label>${st.label}</label></stream>`));
    for (const s of this.sessions) {
      out.push(`<sessionrecordingassoc session_id="${s.id}">${s.stop ? `<disassociate-time>${s.stop}</disassociate-time>` : `<associate-time>${s.start}</associate-time>`}</sessionrecordingassoc>`);
      for (const p of s.parts) {
        out.push(`<participantsessionassoc participant_id="${p.id}" session_id="${s.id}">${s.stop ? `<disassociate-time>${s.stop}</disassociate-time>` : `<associate-time>${s.start}</associate-time>`}`
          + `${ipt({ isCallingParty: p.calling ? 'true' : 'false' })}</participantsessionassoc>`);
      }
    }
    for (const p of parts) {
      // separated: participant i sends stream i; mixed: everyone sends and receives the one stream
      const i = this.sessions[0].parts.indexOf(p);
      const send = this.bt.mode === 'mixed' ? this.streamIds[0] : this.streamIds[Math.max(0, i)];
      const recv = this.bt.mode === 'mixed' ? this.streamIds[0] : this.streamIds[1 - Math.max(0, i)];
      out.push(`<participantstreamassoc participant_id="${p.id}"><send>${send}</send><recv>${recv}</recv></participantstreamassoc>`);
    }
    out.push('</recording>', '');
    return out.join('\r\n');
  }

  buildBody() {
    const boundary = `bt${crypto.randomBytes(6).toString('hex')}`;
    const body = [`--${boundary}`, 'Content-Type: application/sdp', '', this.buildSdp(),
      `--${boundary}`, 'Content-Type: application/rs-metadata+xml', 'Content-Disposition: recording-session', '', this.buildMetadata('complete'),
      `--${boundary}--`, ''].join('\r\n');
    return { body, contentType: `multipart/mixed;boundary=${boundary}` };
  }

  /** UPDATE with partial metadata (IPTrade sends it when the call is answered, swapped, joined or left). */
  async update(why) {
    try {
      const res = await this.request('UPDATE', { body: this.buildMetadata('partial'), contentType: 'application/rs-metadata+xml', extra: [['Contact', this.contact()]] });
      this.summary.updates = (this.summary.updates || 0) + 1;
      this.log(`UPDATE (${why}) → ${res.status}`);
      if (res.status >= 300) this.summary.error = `UPDATE ${why}: ${res.status}`;
    } catch (err) {
      this.summary.error = `UPDATE ${why}: ${err.message}`;
    }
  }

  schedule() {
    super.schedule();
    const at = (ms, fn) => this.timers.push(setTimeout(() => { if (!this.ended) fn(); }, ms));
    const b = this.bt;
    // answered: CallState 1; then swapped from handset 1 to handset 2
    at(b.updateAtMs, () => { this.sessions[0].callState = 1; this.update('answered'); });
    if (b.device === undefined) at(b.updateAtMs + 1500, () => { this.sessions[0].deviceId = 4; this.update('moved to handset 2'); }); // a fixed device stays put
    if (b.mode === 'mixed') {
      const [a] = this.o.participants;
      at(b.joinAtMs || b.updateAtMs + 3000, () => {
        this.sessions.push({
          id: b64id(), callId: `Turret-${this.o.index}-callId-02`, callType: 2, deviceId: 10, direction: 1, slot: '111102', callRef: '2147483661', callRefAdded: this.sessions[0].callRef,
          talk: 2, suid: `${b.user}-b`, turret: b.turret, callState: 1, start: new Date().toISOString(), stop: null,
          parts: [{ id: b64id(), aor: 'sip:3333@10.12.1.230', name: 'Line 3333', calling: true }, { id: b64id(), aor: a.aor, name: a.name, calling: false }],
        });
        this.update('second call joined the channel');
      });
      at(b.leaveAtMs || b.updateAtMs + 6000, () => {
        if (this.sessions[1]) { this.sessions[1].stop = new Date().toISOString(); this.update('second call left'); }
      });
    }
  }

  /** BYE carrying the sessions' stop times, as IPTrade sends it. */
  async stop() {
    if (this.ended || this.stopping) return this.done;
    this.stopping = true;
    this.streams.forEach((s) => s.stop());
    const now = new Date().toISOString();
    for (const s of this.sessions) if (!s.stop) s.stop = now;
    if (this.toTag) {
      try {
        const res = await this.request('BYE', { body: this.buildMetadata('bye'), contentType: 'application/rs-metadata+xml' });
        if (res.status >= 300) this.summary.error = `BYE: ${res.status} ${res.reason}`;
      } catch (err) {
        this.summary.error = `BYE: ${err.message}`;
      }
    }
    this.finish();
    return this.done;
  }
}

module.exports = { BtTurretCall };
