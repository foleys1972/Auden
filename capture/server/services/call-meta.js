'use strict';
/**
 * Call metadata for a recording, with the field names of Verint Verba / VFC's conversation metadata, so systems
 * and people used to Verba find the same fields. Built when a logger's call is archived from:
 *   - the recording INVITE(s): Call-IDs, Cisco x-nearend/x-farend parameters, Cisco-Guid, Session-ID, identity and
 *     transfer headers, SDP (recorder/lib/srs.js → signalling())
 *   - SIPREC metadata (participants) for SBC calls
 *   - the media actually received (source address, codec), the speech analysis (silence, crosstalk)
 *   - the console: the person and org unit the call was filed under, the logger, the end reason
 * A field the source does not supply is null, and `notAvailable` says why — nothing is guessed.
 */
const bt = require('../../common/bt-siprec');

const FIELDS = [
  'id', 'modality_id', 'native_id', 'native_call_id', 'owner_eid', 'location_eid', 'cisco_guid', 'ms_conversation_id', 'location',
  'source_device', 'source_eth', 'source_ip', 'source_caller_id', 'source_name',
  'destination_device', 'destination_eth', 'destination_ip', 'destination_caller_id', 'destination_name',
  'referred_by', 'refer_to', 'recorded_cid', 'recorded_uid', 'start_time', 'end_time', 'audio_codec_id', 'video_codec_id',
  'direction_id', 'cause_id', 'signaling_id', 'recorder_service_id', 'recorded_party', 'ondemand', 'conference', 'keep',
  'controlled', 'voice_mail', 'platform_call_id', 'meeting_id', 'meeting_uri', 'source_user_id', 'destination_user_id',
  'agent_id', 'encryption_id', 'signature_id', 'enterprise_id', 'cisco_id_nearend', 'cisco_id_farend',
  'silence_percent', 'crosstalk_percent', 'longest_silence_length', 'sms', 'secondary',
];

/** Verba's time format: UTC, YYYY.MM.DD HH:mm:ss.SSS */
const verbaTime = (d) => {
  if (!d) return null;
  const x = new Date(d);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${x.getUTCFullYear()}.${p(x.getUTCMonth() + 1)}.${p(x.getUTCDate())} ${p(x.getUTCHours())}:${p(x.getUTCMinutes())}:${p(x.getUTCSeconds())}.${p(x.getUTCMilliseconds(), 3)}`;
};
/** Cisco phone device names carry the MAC: SEP001122334455 → 00:11:22:33:44:55 */
const macOf = (device) => {
  const m = /^SEP([0-9A-F]{12})$/i.exec(device || '');
  return m ? m[1].match(/../g).join(':').toLowerCase() : null;
};
const isPhone = (d) => /^(SEP|CSF|BOT|TCT|TAB|CIPC|ATA|AN)/i.test(d || '');
const isConference = (d, addr) => /^(CFB|CONF|ConferenceBridge)/i.test(d || '') || /^b0\d{6,}/i.test(addr || '');
const ipOf = (src) => (src ? String(src).replace(/:\d+$/, '') : null);
const first = (h, name) => (h && h[name] && h[name][0]) || null;
const uriOf = (v) => (v ? ((/<([^>]+)>/.exec(v) || [])[1] || String(v).split(';')[0]).trim() : null);
const displayOf = (v) => (v ? (((/^\s*"?([^"<]*?)"?\s*</.exec(v) || [])[1] || '').trim() || null) : null);
const userOf = (uri) => (uri ? ((/^(?:sips?:|tel:)?([^@;>]+)/.exec(uri) || [])[1] || null) : null);

/**
 * @param {object} x
 * @param {object} x.r          what ingest() received (args from the logger upload, processing info)
 * @param {string} x.uuid @param {Date} x.start @param {Date} x.end
 * @param {{orgUnitId:number, traderId:number|null}} x.pl  where the call was filed
 * @param {object|null} x.trader  the recorded person { id, login, display_name }
 * @param {object|null} x.farPerson  the other party, when it maps to a person { id, login, display_name }
 * @param {object|null} x.recorder  the logger { id, name, org_unit_id, status }
 * @param {object|null} x.q  call quality (with .speech and .speech.conversation)
 */
function build({ r, uuid, start, end, pl, trader, farPerson, recorder, q }) {
  const v = Object.fromEntries(FIELDS.map((f) => [f, null]));
  const na = {};
  const received = (r.processing && r.processing.receivedStreams) || [];
  const NAMES = { pcma: 'PCMA (G.711 A-law)', pcmu: 'PCMU (G.711 µ-law)', g722: 'G.722 (wideband, 16 kHz)', g729: 'G.729 (8 kbit/s)', opus: 'Opus (wideband, recorded at 16 kHz)' };
  // the codec each side arrived in (older recordings: from the packet statistics)
  const qcodec = (label) => ((((r.quality && r.quality.streams) || []).find((x) => String(x.label) === String(label)) || {}).stats || {}).codec;
  const codecs = [...new Set(received.map((s) => s.codec || qcodec(s.label)).filter(Boolean))].map((c) => NAMES[c] || c);
  const conv = q && q.speech && q.speech.conversation;
  const cisco = r.cisco || null;
  const bib = !!cisco;

  // common
  v.id = uuid;
  v.modality_id = 'voice';
  v.owner_eid = pl.orgUnitId || null;
  v.location_eid = recorder ? recorder.org_unit_id : null;
  v.location = recorder ? ((recorder.status && recorder.status.hostname) || recorder.name) : null;
  v.recorder_service_id = recorder ? recorder.id : null;
  v.start_time = verbaTime(start);
  v.end_time = verbaTime(end);
  v.audio_codec_id = codecs.join(', ') || null;
  v.cause_id = (q && q.endReason) || null;
  v.recorded_uid = trader ? trader.id : null;
  v.source_user_id = trader ? trader.id : null;
  v.agent_id = trader ? trader.login : null;
  v.silence_percent = conv ? conv.silencePct : null;
  v.crosstalk_percent = conv ? conv.crosstalkPct : null;
  v.longest_silence_length = conv ? conv.longestSilenceSec : null;
  v.secondary = 0; // 2N copies are not made yet: every recording is the primary
  v.video_codec_id = null;
  na.video_codec_id = 'audio-only call';
  na.ms_conversation_id = 'Microsoft Lync/Skype field';
  na.meeting_id = 'Microsoft Lync/Skype field';
  na.meeting_uri = 'Microsoft Lync/Skype field';
  na.sms = 'voice call';
  na.encryption_id = 'archive files are not encrypted at rest by the recorder (protected by write-once storage and hashes)';
  na.signature_id = 'integrity is by SHA-256 hashes in the manifest and the audit hash chain, not a signature';
  na.ondemand = 'not signalled in the recording INVITE';
  na.controlled = 'not signalled in the recording INVITE';
  na.keep = 'not signalled in the recording INVITE';
  na.voice_mail = 'not signalled in the recording INVITE';
  if (!conv) for (const f of ['silence_percent', 'crosstalk_percent', 'longest_silence_length']) na[f] = 'speech check was off or could not run';
  if (!trader) for (const f of ['recorded_uid', 'source_user_id', 'agent_id']) na[f] = 'the recorded party is not mapped to a person';

  if (bib) {
    const near = (cisco.legs && cisco.legs.near) || null;
    const far = (cisco.legs && cisco.legs.far) || null;
    const h = (near && near.headers) || (far && far.headers) || {};
    const nearStream = received.find((s) => String(s.label) === '1');
    v.signaling_id = 'SIP (Cisco CUCM Built-in-Bridge)';
    v.native_call_id = (near && near.callId) || (far && far.callId) || null;
    v.native_id = [near && near.callId, far && far.callId].filter(Boolean).join('|') || null;
    v.cisco_guid = first(h, 'cisco-guid');
    if (!v.cisco_guid) na.cisco_guid = 'CUCM did not send a Cisco-Guid header on the recording legs';
    v.cisco_id_nearend = cisco.refci || null;
    v.cisco_id_farend = cisco.farRefci || null;
    // both parties' recordings of an internal call get the same value, so they can be related
    v.platform_call_id = cisco.refci && cisco.farRefci ? `${cisco.cluster || 'cucm'}:${[cisco.refci, cisco.farRefci].sort().join('-')}` : (cisco.refci ? `${cisco.cluster || 'cucm'}:${cisco.refci}` : null);
    v.source_device = cisco.nearDevice || null;
    v.destination_device = cisco.farDevice || null;
    v.source_eth = macOf(cisco.nearDevice);
    v.destination_eth = macOf(cisco.farDevice);
    if (!v.destination_eth) na.destination_eth = cisco.farDevice ? 'the far end is not a Cisco phone (SEP device)' : 'CUCM did not name the far-end device';
    v.source_ip = ipOf(nearStream && nearStream.rtpSource) || (near && near.sdp && near.sdp.connection) || null;
    na.destination_ip = 'Built-in-Bridge forks both directions at the recorded phone: the far end\'s address is not visible';
    v.source_caller_id = cisco.nearAddr || null;
    v.destination_caller_id = cisco.farAddr || null;
    v.recorded_cid = cisco.nearAddr || null;
    const pai = first(h, 'p-asserted-identity') || first(h, 'remote-party-id');
    v.source_name = (trader && trader.display_name) || (near && near.fromDisplay) || displayOf(pai) || null;
    v.destination_name = (farPerson && farPerson.display_name) || (far && far.fromDisplay) || null;
    if (!v.destination_name) na.destination_name = 'the far end is not mapped to a person and CUCM sent no display name';
    v.destination_user_id = farPerson ? farPerson.id : null;
    if (!farPerson) na.destination_user_id = 'the far end is not mapped to a person';
    const referred = first(h, 'referred-by') || first(h, 'diversion');
    v.referred_by = referred ? (userOf(uriOf(referred)) || uriOf(referred)) : null;
    const hist = h['history-info'] || [];
    v.refer_to = hist.length > 1 ? (userOf(uriOf(hist[hist.length - 1])) || uriOf(hist[hist.length - 1])) : null;
    if (!v.referred_by) na.referred_by = 'no transfer or forwarding was signalled (Referred-By / Diversion)';
    if (!v.refer_to) na.refer_to = 'no transfer or forwarding was signalled (History-Info)';
    v.conference = isConference(cisco.farDevice, cisco.farAddr);
    // CUCM's recording legs say who was recorded (near end) but not who placed the call
    v.direction_id = !cisco.farDevice ? 'unknown' : isConference(cisco.farDevice, cisco.farAddr) ? 'conference' : isPhone(cisco.farDevice) ? 'internal' : 'external';
    na.recorded_party = 'CUCM\'s recording legs do not say whether the recorded phone placed or received the call (needs CUCM CDR or JTAPI)';
    if (v.direction_id !== 'internal') na.direction_id = 'inbound or outbound is not signalled on Built-in-Bridge legs (needs CUCM CDR or JTAPI)';
    na.enterprise_id = 'SIPREC multi-tenant field';
    v.session_id = first(h, 'session-id');
    v.cluster_id = cisco.cluster || null;
    v.user_agent = first(h, 'user-agent') || first(h, 'server');
  } else {
    const s = r.signalling || null;
    const h = (s && s.headers) || {};
    const sr = r.siprec || {};
    const caller = sr.caller || {};
    const callee = sr.callee || {};
    v.signaling_id = 'SIPREC';
    v.native_call_id = r.sipCallId || null;
    v.native_id = [s && s.callId, sr.recordingSessionId].filter(Boolean).join('|') || null;
    v.platform_call_id = r.sipCallId || null;
    v.cisco_guid = first(h, 'cisco-guid');
    if (!v.cisco_guid) na.cisco_guid = 'the SBC did not pass a Cisco-Guid';
    v.source_caller_id = userOf(caller.aor) || caller.number || null;
    v.source_name = caller.name || null;
    v.destination_caller_id = userOf(callee.aor) || callee.number || null;
    v.destination_name = callee.name || null;
    v.source_user_id = trader ? trader.id : null;
    v.destination_user_id = farPerson ? farPerson.id : null;
    v.recorded_cid = v.source_caller_id;
    v.direction_id = r.direction || 'unknown';
    na.source_ip = 'SIPREC media comes from the SBC, not the parties';
    na.destination_ip = 'SIPREC media comes from the SBC, not the parties';
    v.sbc_ip = r.sbc || (s && s.signallingFrom) || null;
    v.session_id = first(h, 'session-id');
    v.user_agent = first(h, 'user-agent') || first(h, 'server');
    for (const f of ['source_device', 'destination_device', 'source_eth', 'destination_eth', 'cisco_id_nearend', 'cisco_id_farend']) na[f] = 'Cisco Built-in-Bridge field';
    na.recorded_party = 'not stated in the SIPREC metadata';
  }
  // encryption on the way to the recorder: SRTP audio (decrypted by the logger), SIP over TLS from the source
  const suites = [...new Set(received.map((s) => s.srtp).filter(Boolean))];
  v.media_encryption = suites.length ? `SRTP ${suites.join(', ')}${suites.length && received.some((s) => !s.srtp) ? ' (some streams unencrypted)' : ''}` : (received.length ? 'none (plain RTP)' : null);
  const legs = bib ? [cisco.legs && cisco.legs.near, cisco.legs && cisco.legs.far].filter(Boolean) : [r.signalling].filter(Boolean);
  const tps = [...new Set(legs.map((l) => l.sourceTransport || l.transport).filter(Boolean))];
  v.signaling_security = tps.length ? tps.map((t) => (t === 'tls' ? 'SIP over TLS' : `SIP over ${t.toUpperCase()} (not encrypted)`)).join(', ') : null;
  if (!v.signaling_security) na.signaling_security = 'recorded before the signalling transport was kept';
  // a call moved between loggers is recorded in segments (linked by the Call-ID)
  if (r.takeover) {
    v.segment = r.takeover.planned
      ? `continued from logger ${r.takeover.fromLogger || '?'} (moved for maintenance ${r.takeover.at || ''})`
      : `continued after logger ${r.takeover.fromLogger || '?'} failed (moved ${r.takeover.at || ''})`;
  }
  if (r.movedTo) v.segment = `${v.segment ? `${v.segment}; ` : ''}moved on to logger ${r.movedTo.logger || '?'} (${r.movedTo.at || ''}) — the call continues in the next segment`;
  // a long call (an open speaker line) cut into recordings of a set length: each part is its own recording
  if (r.split) {
    v.split_index = r.split.index;
    v.split_every_minutes = r.split.every || null;
    const cut = `part ${r.split.index} of a long call cut into recordings${r.split.every ? ` of ${r.split.every} min` : ''}${r.split.next ? ' — it continues in the next recording' : ' — the last part'}`;
    v.segment = v.segment ? `${v.segment}; ${cut}` : cut;
  }
  // the markers that tie the parts of one call together (services/call-parts.js)
  if (r.takeover && r.takeover.fromLogger) v.moved_from_logger = Number(r.takeover.fromLogger) || null;
  if (r.movedTo && r.movedTo.logger) v.moved_to_logger = Number(r.movedTo.logger) || null;
  // BT IPTrade turrets / TPO: every IPTrade field, decoded (common/bt-siprec.js)
  const btExt = !bib && r.siprec && r.siprec.ext;
  const btSum = btExt ? bt.summarize(btExt, { mode: r.siprec.mode }) : null;
  if (btSum) {
    Object.assign(v, btSum);
    v.bt_session_list = bt.btSessions(btExt).slice(0, 200).map((s) => ({
      session_id: s.sessionId, call_id: s.callId, call_type: s.callTypeText, device: s.deviceText, direction: s.directionText, slot: s.slot,
      intercom_group: s.intercomGroupText, call_ref: s.callRef, call_ref_added: s.callRefAdded, talk_state: s.talkStateText, login: s.suid, turret_id: s.turretId, bridge_id: s.bridgeId,
      call_state: s.callStateText, cti_only: s.ctiOnly, test_call: s.test, call_alert_from: s.callAlertFrom, call_alert_to: s.callAlertTo,
      start: s.start, stop: s.stop, parties: s.parties.map((p) => ({ aor: p.aor, name: p.name, calling: p.calling })),
    }));
    v.bt_history = (btExt.history || []).slice(0, 200);
    v.agent_id = v.agent_id || btSum.bt_user_id;
    if (v.direction_id === 'unknown' && bt.direction(btExt)) v.direction_id = bt.direction(btExt);
    // the turret's call id relates this recording to the same call elsewhere (WBA, the other party's turret)
    v.platform_call_id = btSum.bt_call_id || v.platform_call_id;
    v.signaling_id = r.siprec.protocol === 'vrcommand'
      ? `VRCOMMAND (BT IPTrade, ${r.siprec.mode || 'separated'} mode)`
      : `SIPREC (BT IPTrade, ${r.siprec.mode || 'separated'} mode)`;
    if (r.siprec.protocol === 'vrcommand') {
      v.signaling_security = r.siprec.controlVia
        ? 'TCP control session via a recording router, RTP copied by the turret to this logger'
        : 'TCP control session, RTP copied by the turret';
      delete na.signaling_security;
      if (r.sbc) { v.source_ip = r.sbc; delete na.source_ip; }
      na.destination_ip = 'the turret copies both directions to this recorder';
      if (Array.isArray(r.siprec.tags) && r.siprec.tags.length) {
        v.bt_tags = r.siprec.tags.slice(0, 20).map((t) => `${t.name || 'tag'}=${t.value}`).join(', ');
      }
    }
    if (r.siprec.mode === 'mixed') v.conference = btSum.bt_sessions > 1;
  }
  for (const f of FIELDS) if (v[f] === null && !na[f]) na[f] = 'not supplied by the source';
  for (const f of Object.keys(na)) if (v[f] !== null && v[f] !== undefined) delete na[f];
  return { ...v, notAvailable: na };
}

module.exports = { build, FIELDS, verbaTime, macOf };
