'use strict';
/**
 * Archives a finished recording: copies each participant stream into the archive,
 * hashes everything, writes metadata.json (with the hashes), fixes the retention date,
 * applies open-ended legal holds and writes the audit entry — all in one transaction.
 *
 * Used by loggers (SIPREC / BiB calls), import servers (Zoom, Genesys … recordings) and the demo seeder.
 * Chat conversations go through ingestChat(): they are archived the same way, then grow by appending
 * write-once message batches as new messages arrive.
 */
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { tx } = require('../db');
const store = require('./archive-store');
const wav = require('./wav');
const org = require('./org');
const holds = require('./holds');
const identities = require('./identities');
const types = require('./integration-types');
const audit = require('./audit');
const quality = require('./quality');
const settings = require('./settings');
const callMeta = require('./call-meta');
const customFields = require('./custom-fields');

const MEDIA = ['voice', 'video', 'chat'];

/** Router hops a logger recorded on the INVITE (top Via): the SIPREC leg, or each Cisco leg. */
function routerHops(r) {
  const hops = [];
  const add = (sig) => {
    const v = sig && typeof sig.via === 'string' ? sig.via : '';
    if ((/^[A-Za-z0-9._:-]{3,80}$/.test(v) || /^\[[0-9a-f:.]+\](?::\d{1,5})?$/i.test(v)) && !hops.includes(v)) hops.push(v);
  };
  add(r && r.signalling);
  const legs = r && r.cisco && r.cisco.legs;
  if (legs && typeof legs === 'object') for (const leg of Object.values(legs)) add(leg);
  return hops.slice(0, 4);
}
const safeExt = (name) => {
  const e = path.extname(String(name || '')).toLowerCase();
  return /^\.[a-z0-9]{1,8}$/.test(e) ? e : '';
};
const safeLabel = (l) => String(l).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40) || 'file';

/** Where a file lives in the archive: audio as before; everything else under files/. */
/** Calendar date and time of an instant in a time zone, with its UTC offset: 2026-11-08T16:07:08.059+00:00 */
function localTime(d, tz) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZoneName: 'longOffset',
  }).formatToParts(d).map((p) => [p.type, p.value]));
  const off = (parts.timeZoneName || 'GMT').replace('GMT', '') || '+00:00';
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}.${String(d.getUTCMilliseconds()).padStart(3, '0')}${off}`;
}

/**
 * Where a recording is archived: <site folder>/<person login>/<YYYY>/<MM>/<DD>/<uuid>, the date being the site's
 * local date. Calls with no site or no person go under no-site / unattributed.
 */
async function archiveKeyFor(c, pl, start, uuid) {
  const tz = pl.site ? pl.site.timeZone : ((await settings.get('general')).timezone || 'UTC');
  const local = localTime(start, tz);
  const person = pl.traderId ? (await c.query('SELECT login FROM traders WHERE id = $1', [pl.traderId])).rows[0] : null;
  const key = [pl.site ? pl.site.folder : 'no-site', person ? org.folderName(person.login, 'person') : 'unattributed',
    local.slice(0, 4), local.slice(5, 7), local.slice(8, 10), uuid].join('/');
  return { key, timeZone: tz, localStart: local };
}

function fileKey(archiveKey, f) {
  if ((f.kind || 'audio') === 'audio') return `${archiveKey}/audio/stream-${f.label}${f.ext || '.wav'}`; // .flac / .opus when encoded
  const dir = f.kind === 'chat' ? 'chat' : f.kind === 'attachment' ? 'attachments' : 'original';
  return `${archiveKey}/${dir}/${safeLabel(f.label)}${safeExt(f.name || f.path)}`;
}

/**
 * Person, org unit and retention for a new record.
 * Order: explicit unit > line > matched person > default site (recorder or integration) > firm.
 */
async function placement(c, r, start) {
  let traderId = null;
  let identityId = null;
  let traderMatch = null;
  let orgUnitId = r.orgUnitId || null;
  // 1) identities the call carried (e.g. Cisco extension 1234), as mapped at the call's start time
  const hit = await identities.resolve(c, { integrationId: r.integrationId, identities: r.identities || [], at: start.toISOString() });
  if (hit) {
    traderId = hit.traderId;
    identityId = hit.identityId;
    traderMatch = `identity ${hit.match}`;
  } else if (r.traderLogin) {
    // 2) fall back to a login supplied directly (e.g. by WBA). A leaver's login only counts for calls made before they left.
    const { rows } = await c.query('SELECT id FROM traders WHERE lower(login) = lower($1) AND (left_at IS NULL OR left_at > $2)', [r.traderLogin, start.toISOString()]);
    if (rows[0]) { traderId = rows[0].id; traderMatch = 'login'; }
  }
  if (traderId && !orgUnitId) {
    const { rows } = await c.query('SELECT org_unit_id FROM traders WHERE id = $1', [traderId]);
    orgUnitId = rows[0].org_unit_id;
  }
  if (!orgUnitId && r.defaultOrgUnitId) orgUnitId = r.defaultOrgUnitId;
  if (r.lineId) {
    const { rows } = await c.query('SELECT org_unit_id FROM lines WHERE id = $1', [r.lineId]);
    if (!rows[0]) throw new Error(`line ${r.lineId} not found`);
    orgUnitId = rows[0].org_unit_id;
  }
  if (!orgUnitId) orgUnitId = await org.rootId(c);
  const retention = await org.effectiveRetention({ lineId: r.lineId, orgUnitId, traderId, start }, c);
  const retentionUntil = new Date(start.getTime() + retention.days * 86400000);
  const site = await org.siteOf({ orgUnitId, traderId }, c);
  return { traderId, identityId, traderMatch, orgUnitId, retention, retentionUntil, site };
}

/** Everyone in the conversation, each matched to a person where a mapping exists. Unmapped internal ones go to the work list. */
async function addParticipants(c, recordingId, integrationId, list, at) {
  const unmapped = [];
  for (const p of (list || []).slice(0, 500)) {
    if (!p || !p.kind || p.value == null || String(p.value).trim() === '') continue;
    const value = String(p.value).trim().slice(0, 300);
    const norm = types.normalize(p.kind, value);
    let traderId = null;
    if (integrationId) {
      const { rows: [m] } = await c.query(
        `SELECT trader_id FROM trader_identities WHERE integration_id = $1 AND kind = $2 AND value_norm = $3
           AND valid_from <= $4 AND (valid_to IS NULL OR valid_to > $4) LIMIT 1`, [integrationId, p.kind, norm, at],
      );
      if (m) traderId = m.trader_id;
      else if (p.internal !== false) unmapped.push({ kind: p.kind, value });
    }
    await c.query(
      `INSERT INTO recording_participants (recording_id, kind, value, value_norm, display_name, internal, trader_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (recording_id, kind, value_norm) DO UPDATE SET
         display_name = COALESCE(recording_participants.display_name, EXCLUDED.display_name),
         internal = COALESCE(recording_participants.internal, EXCLUDED.internal),
         trader_id = COALESCE(recording_participants.trader_id, EXCLUDED.trader_id)`,
      [recordingId, String(p.kind).slice(0, 40), value, norm, p.name ? String(p.name).slice(0, 200) : null,
        typeof p.internal === 'boolean' ? p.internal : null, traderId],
    );
  }
  if (integrationId && unmapped.length) await identities.recordSightings(c, integrationId, unmapped);
}

/** Copies files into the archive and returns stream rows ready to insert. */
async function putFiles(archiveKey, files) {
  const rows = [];
  let bytes = 0;
  for (const f of files) {
    const key = fileKey(archiveKey, f);
    const put = await store.putFile(key, f.path);
    bytes += put.size;
    rows.push({ ...f, key, ...put });
  }
  return { rows, bytes };
}

async function insertStreams(c, recordingId, rows) {
  for (const s of rows) {
    const kind = s.kind || 'audio';
    await c.query(
      `INSERT INTO recording_streams (recording_id, label, role, participant_aor, participant_name, file_key,
         codec, sample_rate, size_bytes, duration_ms, sha256, kind, file_name, content_type)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [recordingId, s.label, kind === 'audio' ? s.role : 'mixed', s.aor || null, s.name && kind === 'audio' ? s.name : null, s.key,
        kind === 'audio' ? (s.codec || 'pcm_s16le') : (s.contentType || 'application/octet-stream'), kind === 'audio' ? s.info.sampleRate : 0,
        s.size, kind === 'audio' ? s.info.durationMs : 0, s.sha256, kind,
        kind === 'audio' ? null : (s.name ? String(s.name).slice(0, 255) : path.basename(s.path)), s.contentType || (kind === 'audio' ? 'audio/wav' : null)],
    );
  }
}

/**
 * @param {object} r
 * @param {string} r.startTime  ISO
 * @param {string} [r.endTime]
 * @param {string} [r.sipCallId] @param {string} [r.callRef]
 * @param {number} [r.lineId] @param {string} [r.traderLogin] @param {number} [r.orgUnitId]
 * @param {number} [r.integrationId]  source integration (e.g. a CUCM cluster, a Zoom account)
 * @param {Array<{kind:string, value:string}>} [r.identities]  identities seen on the call, tried in order
 * @param {'inbound'|'outbound'|'internal'|'unknown'} [r.direction]
 * @param {string} [r.localParty] @param {string} [r.remoteParty] @param {string} [r.counterparty]
 * @param {Array<{label:string, role:'local'|'remote'|'mixed', aor?:string, name?:string, path:string, kind?:'audio'|'original'|'attachment', contentType?:string}>} r.streams
 *        audio streams are 16-bit PCM WAV; 'original' and 'attachment' files are archived as delivered
 * @param {Array<{streamLabel?:string, speaker?:string, startMs:number, endMs:number, text:string, confidence?:number}>} [r.transcript]
 * @param {string} [r.notes]
 * @param {number} [r.recorderId]  node that captured or imported it
 * @param {number} [r.defaultOrgUnitId]  used only when no line or person decides the org unit
 * @param {object} [r.siprec]  SIPREC metadata as received — archived verbatim
 * @param {object} [r.source]  platform metadata as received (imports) — archived verbatim
 * @param {'voice'|'video'|'chat'} [r.mediaType] @param {string} [r.channel] @param {string} [r.subject]
 * @param {string} [r.sourceRef]  the platform's id: a second import of the same item returns the first
 * @param {Array<{kind:string, value:string, name?:string, internal?:boolean}>} [r.participants]
 * @param {number} [r.durationMs]  when there is no audio stream
 * @param {'siprec_only'|'enriched'|'source'} [r.metadataStatus]  source = metadata came with the call (Cisco BiB); no turret metadata expected
 */
async function ingest(r) {
  if (!r.streams || !r.streams.length) throw new Error('recording has no streams');
  const start = new Date(r.startTime);
  if (Number.isNaN(start.getTime())) throw new Error('invalid startTime');

  // encoded streams (FLAC, Opus …) bring their PCM info from post-processing; WAVs are read here
  const files = r.streams.map((s) => ({ ...s, kind: s.kind || 'audio', info: (s.kind || 'audio') === 'audio' ? (s.info || wav.info(s.path)) : null }));
  const audio = files.filter((f) => f.kind === 'audio');
  const durationMs = audio.length ? Math.max(...audio.map((f) => f.info.durationMs)) : Math.max(0, Number(r.durationMs) || 0);
  const end = r.endTime ? new Date(r.endTime) : new Date(start.getTime() + durationMs);
  const uuid = crypto.randomUUID();
  const where = {}; // the archive key is chosen once the person and site are known (archiveInTx)

  try {
    const out = await archiveInTx(r, { start, end, durationMs, uuid, where, files });
    if (!out.duplicate) require('./archive-lock').kick(); // WORM store: lock the files now the recording is committed
    // imports carry the platform's own metadata: never correlate them with turret / CTI calls
    if (out.duplicate || r.sourceRef) return out;
    // metadata may have arrived before the audio: try to enrich straight away (never blocks archiving)
    try {
      out.enrichedBy = await require('./correlation').matchRecording(out.id);
    } catch (err) {
      out.enrichError = err.message;
    }
    return out;
  } catch (err) {
    if (where.key) await store.removeTree(where.key).catch(() => {}); // no orphaned audio if the database write failed
    throw err;
  }
}

async function existingBySourceRef(c, integrationId, sourceRef, lock = false) {
  if (!integrationId || !sourceRef) return null;
  const { rows: [x] } = await c.query(
    `SELECT * FROM recordings WHERE integration_id = $1 AND source_ref = $2${lock ? ' FOR UPDATE' : ''}`, [integrationId, sourceRef],
  );
  return x || null;
}

async function archiveInTx(r, { start, end, durationMs, uuid, where, files }) {
  return tx(async (c) => {
    if (r.sourceRef) {
      // serialise imports of the same item, then answer a repeat with the first copy
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`src:${r.integrationId}:${r.sourceRef}`]);
      const dup = await existingBySourceRef(c, r.integrationId, r.sourceRef);
      if (dup) return { id: dup.id, uuid: dup.uuid, duplicate: true };
    }
    const pl = await placement(c, r, start);
    const place = await archiveKeyFor(c, pl, start, uuid);
    const archiveKey = place.key;
    where.key = archiveKey;
    // call quality from the logger's packet statistics (loggers only; imports have none)
    const q = r.quality ? quality.assess(r.quality, await settings.get('monitoring'), durationMs) : null;
    if (q && r.speech) q.speech = r.speech; // speech check from post-processing (services/processing.js)
    // call metadata (Verba field names) for logger calls: needs the person and logger, so it is built after placement
    let cm = null;
    if (r.processing) {
      const one = async (sql, p) => (await c.query(sql, p)).rows[0] || null;
      const trader = pl.traderId ? await one('SELECT id, login, display_name FROM traders WHERE id = $1', [pl.traderId]) : null;
      const recorder = r.recorderId ? await one('SELECT id, name, org_unit_id, status FROM recorders WHERE id = $1', [r.recorderId]) : null;
      // the other party, if its extension / address is mapped to a person (read only: no 'unmapped' sighting)
      const farAddr = r.cisco ? r.cisco.farAddr : (r.siprec && r.siprec.callee && (r.siprec.callee.number || r.siprec.callee.aor)) || null;
      const farPerson = farAddr && r.integrationId ? await one(
        `SELECT t.id, t.login, t.display_name FROM trader_identities i JOIN traders t ON t.id = i.trader_id
         WHERE i.integration_id = $1 AND i.value_norm = $2 AND i.valid_from <= $3 AND (i.valid_to IS NULL OR i.valid_to > $3) LIMIT 1`,
        [r.integrationId, types.normalize('extension', String(farAddr).replace(/^sips?:|@.*$/g, '')), start.toISOString()],
      ) : null;
      cm = callMeta.build({ r, uuid, start, end, pl, trader, farPerson, recorder, q });
    }
    // custom fields defined on the integration, from what is known now (CDR and WBA fields follow when they match)
    const cf = customFields.evaluate(await customFields.definitions(r.integrationId, c), ['sip_header', 'cisco_param', 'siprec', 'import'], customFields.archiveContext(r));
    if (cm) cm.customSources = cf.sources;

    // copy audio and originals into the archive (write-once, read-only)
    const { rows: streamRows, bytes: fileBytes } = await putFiles(archiveKey, files);
    let bytes = fileBytes;
    const transcript = r.transcript || [];
    if (transcript.length) {
      const put = await store.putBuffer(`${archiveKey}/transcript.json`, Buffer.from(JSON.stringify(transcript, null, 2)));
      bytes += put.size;
    }
    const mediaType = MEDIA.includes(r.mediaType) ? r.mediaType : 'voice';
    const metadata = {
      uuid, mediaType, channel: r.channel || null, subject: r.subject || null, sourceRef: r.sourceRef || null,
      sipCallId: r.sipCallId || null, callRef: r.callRef || null,
      startTime: start.toISOString(), endTime: end.toISOString(), durationMs,
      // the site's local time (the archive folder's date is the local date)
      timeZone: place.timeZone, localStartTime: place.localStart, localEndTime: localTime(end, place.timeZone),
      site: pl.site ? { id: pl.site.id, name: pl.site.name, folder: pl.site.folder, timeZone: pl.site.timeZone } : null,
      direction: r.direction || 'unknown', localParty: r.localParty || null, remoteParty: r.remoteParty || null,
      counterparty: r.counterparty || null, lineId: r.lineId || null, traderLogin: r.traderLogin || null,
      integrationId: r.integrationId || null, identities: r.identities || [], participants: r.participants || [], traderMatch: pl.traderMatch,
      recorderId: r.recorderId || null, siprec: r.siprec || null, source: r.source || null,
      ...(q ? { quality: q } : {}),
      // how the logger's streams became the archived file(s): received hashes, combining, transcription
      ...(r.processing ? { archiveFormat: r.archiveFormat || 'separate', processing: r.processing } : {}),
      ...(r.cisco ? { cisco: r.cisco } : {}),
      ...(r.takeover ? { takeover: r.takeover } : {}),
      ...(r.movedTo ? { movedTo: r.movedTo } : {}),
      ...(r.split ? { split: r.split } : {}),
      ...(r.signalling ? { signalling: r.signalling } : {}),
      ...(cm ? { callMetadata: cm } : {}),
      ...(Object.keys(cf.values).length ? { customFields: cf.values } : {}),
      retention: { days: pl.retention.days, source: pl.retention.source, until: pl.retentionUntil.toISOString() },
      files: streamRows.map((s) => ({ path: s.key.slice(archiveKey.length + 1), label: s.label, kind: s.kind, role: s.role, name: s.name || null, sha256: s.sha256, bytes: s.size })),
    };
    const manifest = await store.putBuffer(`${archiveKey}/metadata.json`, Buffer.from(JSON.stringify(metadata, null, 2)));
    bytes += manifest.size;

    const { rows: [rec] } = await c.query(
      `INSERT INTO recordings (uuid, sip_call_id, call_ref, org_unit_id, line_id, trader_id, direction,
         local_party, remote_party, counterparty, start_time, end_time, duration_ms, status,
         retention_days, retention_until, archive_key, archive_bytes, manifest_sha256, archived_at, notes,
         integration_id, identity_id, trader_match, metadata_status, recorder_id, identities, media_type, channel, subject, source_ref)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'archived',$14,$15,$16,$17,$18,now(),$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29)
       RETURNING id`,
      [uuid, r.sipCallId || null, r.callRef || null, pl.orgUnitId, r.lineId || null, pl.traderId, r.direction || 'unknown',
        r.localParty || null, r.remoteParty || null, r.counterparty || null, start.toISOString(), end.toISOString(),
        durationMs, pl.retention.days, pl.retentionUntil.toISOString(), archiveKey, bytes, manifest.sha256, r.notes || null,
        r.integrationId || null, pl.identityId, pl.traderMatch,
        r.metadataStatus || (r.lineId || r.traderLogin ? 'enriched' : 'siprec_only'), r.recorderId || null,
        JSON.stringify((r.identities || []).map((x) => ({ kind: x.kind, value: String(x.value) }))),
        mediaType, r.channel || null, r.subject ? String(r.subject).slice(0, 500) : null, r.sourceRef || null],
    );
    await insertStreams(c, rec.id, streamRows);
    await c.query(
      `UPDATE recordings SET site_unit_id = $2, time_zone = $3, archive_store = $4,
       recorded_local_start = $5, recorded_local_end = $6 WHERE id = $1`,
      [rec.id, pl.site ? pl.site.id : null, place.timeZone, store.defaultName(), place.localStart, localTime(end, place.timeZone)],
    );
    const hops = routerHops(r);
    if (hops.length) await c.query('UPDATE recordings SET router_hops = $2 WHERE id = $1', [rec.id, hops]);
    if (q) {
      await c.query('UPDATE recordings SET end_reason = $2, quality_flag = $3, quality = $4 WHERE id = $1', [rec.id, q.endReason, q.flag, q]);
    }
    if (r.processing) {
      await c.query('UPDATE recordings SET speech_flag = $2, archive_format = $3, call_meta = $4 WHERE id = $1', [rec.id, r.speech ? r.speech.flag : null, r.archiveFormat || 'separate', cm]);
    }
    if (Object.keys(cf.values).length) await c.query('UPDATE recordings SET custom_fields = $2 WHERE id = $1', [rec.id, cf.values]);
    for (const t of transcript) {
      await c.query(
        `INSERT INTO transcript_segments (recording_id, stream_label, speaker, start_ms, end_ms, text, confidence)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [rec.id, t.streamLabel || null, t.speaker || null, t.startMs, t.endMs, t.text, t.confidence ?? null],
      );
    }
    await addParticipants(c, rec.id, r.integrationId, r.participants, start.toISOString());
    // a part of a call moved between loggers: tied to its other parts (search, replay and export join them)
    // (a part not ended by its source — moved on, or recovered after its logger failed — may be the first of them)
    const endedHere = q && q.endReason && !['bye', 'cancelled'].includes(q.endReason);
    if (r.sipCallId && (r.takeover || r.movedTo || endedHere)) await require('./call-parts').link(c, rec.id);
    await c.query('SELECT refresh_recording_search($1)', [rec.id]);
    const heldBy = await holds.applyToNewRecording(c, rec.id);
    await audit.record({
      user: null, action: 'recording.archived', targetType: 'recording', targetId: uuid,
      details: { archiveKey, manifestSha256: manifest.sha256, bytes, retentionDays: pl.retention.days, legalHolds: heldBy, mediaType, channel: r.channel || null, sourceRef: r.sourceRef || null },
    }, c);
    return { id: rec.id, uuid, archiveKey, retentionUntil: pl.retentionUntil.toISOString(), legalHolds: heldBy };
  });
}

const EVENTS = ['message', 'edited', 'deleted', 'joined', 'left', 'system', 'attachment'];

/**
 * Archives a chat conversation (or appends to it). One record per conversation and source_ref — importers
 * use "<conversation>:<UTC day>" so persistent rooms are split by day. Each delivery is archived as a new
 * write-once batch file; messages already archived (same id and revision) are skipped, so retries are harmless.
 *
 * @param {object} r
 * @param {number} r.integrationId @param {string} r.sourceRef @param {string} r.channel @param {string} [r.subject]
 * @param {number} [r.recorderId] @param {number} [r.defaultOrgUnitId]
 * @param {Array<{kind,value,name?,internal?}>} [r.participants]  internal ones first: the first mapped one owns the record
 * @param {{path:string, name?:string}} r.batch  the delivery as received (JSON), archived as evidence
 * @param {Array<{id:string, revision?:string, sentAt:string, senderKind?, senderValue?, senderName?, body?, bodyFormat?, event?, attachments?:Array<{name, size?, label?}>, replyTo?}>} r.messages
 * @param {Array<{label:string, path:string, name:string, contentType?:string}>} [r.attachments]  files referenced by messages
 * @param {object} [r.source]  conversation metadata as received
 */
async function ingestChat(r) {
  if (!r.integrationId || !r.sourceRef) throw new Error('chat needs integrationId and sourceRef');
  const msgs = (r.messages || []).filter((m) => m && m.id && !Number.isNaN(new Date(m.sentAt).getTime()));
  if (!msgs.length) throw new Error('chat batch has no messages');
  msgs.sort((a, b) => new Date(a.sentAt) - new Date(b.sentAt));
  const first = new Date(msgs[0].sentAt);
  const last = new Date(msgs[msgs.length - 1].sentAt);
  const written = []; // archive keys written in this attempt, removed if the transaction fails
  try {
    const out = await tx(async (c) => {
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`src:${r.integrationId}:${r.sourceRef}`]);
      let rec = await existingBySourceRef(c, r.integrationId, r.sourceRef, true);
      const created = !rec;
      let pl = null;
      if (!rec) {
        const internal = (r.participants || []).filter((p) => p.internal !== false);
        pl = await placement(c, { ...r, identities: internal.map((p) => ({ kind: p.kind, value: String(p.value) })) }, first);
        const uuid = crypto.randomUUID();
        const place = await archiveKeyFor(c, pl, first, uuid); // <site>/<person>/<local date>/<uuid>, like calls
        const archiveKey = place.key;
        const metadata = {
          uuid, mediaType: 'chat', channel: r.channel || null, subject: r.subject || null, sourceRef: r.sourceRef,
          integrationId: r.integrationId, recorderId: r.recorderId || null, traderMatch: pl.traderMatch,
          firstMessageAt: first.toISOString(), participants: r.participants || [], source: r.source || null,
          timeZone: place.timeZone, localFirstMessageAt: place.localStart,
          site: pl.site ? { id: pl.site.id, name: pl.site.name, folder: pl.site.folder, timeZone: pl.site.timeZone } : null,
          retention: { days: pl.retention.days, source: pl.retention.source, until: pl.retentionUntil.toISOString() },
          note: 'Messages are archived in write-once batches under chat/. Each batch file is hashed in the database (recording_streams).',
        };
        const manifest = await store.putBuffer(`${archiveKey}/metadata.json`, Buffer.from(JSON.stringify(metadata, null, 2)));
        written.push(archiveKey);
        const { rows: [row] } = await c.query(
          `INSERT INTO recordings (uuid, org_unit_id, trader_id, direction, local_party, remote_party, start_time, end_time, duration_ms,
             status, retention_days, retention_until, archive_key, archive_bytes, manifest_sha256, archived_at, integration_id, identity_id,
             trader_match, metadata_status, recorder_id, identities, media_type, channel, subject, source_ref)
           VALUES ($1,$2,$3,'unknown',$4,$5,$6,$7,$8,'archived',$9,$10,$11,$12,$13,now(),$14,$15,$16,'enriched',$17,$18,'chat',$19,$20,$21) RETURNING *`,
          [uuid, pl.orgUnitId, pl.traderId, r.localParty || null, r.remoteParty || null, first.toISOString(), last.toISOString(),
            last - first, pl.retention.days, pl.retentionUntil.toISOString(), archiveKey, manifest.size, manifest.sha256,
            r.integrationId, pl.identityId, pl.traderMatch, r.recorderId || null,
            JSON.stringify(internal.map((x) => ({ kind: x.kind, value: String(x.value) }))),
            r.channel || null, r.subject ? String(r.subject).slice(0, 500) : null, r.sourceRef],
        );
        rec = row;
        await c.query(
          `UPDATE recordings SET site_unit_id = $2, time_zone = $3, archive_store = $4,
           recorded_local_start = $5, recorded_local_end = $6 WHERE id = $1`,
          [rec.id, pl.site ? pl.site.id : null, place.timeZone, store.defaultName(), place.localStart, localTime(last, place.timeZone)],
        );
      }

      // which messages are new
      const { rows: known } = await c.query('SELECT source_msg_id, revision FROM chat_messages WHERE recording_id = $1', [rec.id]);
      const seen = new Set(known.map((k) => `${k.source_msg_id}\u0000${k.revision}`));
      const fresh = msgs.filter((m) => !seen.has(`${String(m.id)}\u0000${String(m.revision || '')}`));
      const dupWithin = new Set();
      const toAdd = fresh.filter((m) => { const k = `${m.id}\u0000${m.revision || ''}`; if (dupWithin.has(k)) return false; dupWithin.add(k); return true; });
      if (!toAdd.length) {
        await addParticipants(c, rec.id, r.integrationId, r.participants, first.toISOString());
        return { id: rec.id, uuid: rec.uuid, duplicate: true, added: 0 };
      }

      // archive this delivery and the attachments it brought
      const { rows: [{ n }] } = await c.query("SELECT COUNT(*)::int AS n FROM recording_streams WHERE recording_id = $1 AND kind = 'chat'", [rec.id]);
      const batchLabel = `chat-${String(n + 1).padStart(4, '0')}`;
      const { rows: [{ a }] } = await c.query("SELECT COUNT(*)::int AS a FROM recording_streams WHERE recording_id = $1 AND kind = 'attachment'", [rec.id]);
      const files = [{ kind: 'chat', label: batchLabel, path: r.batch.path, name: `${batchLabel}.json`, contentType: 'application/json' }];
      const attLabels = new Map();
      (r.attachments || []).forEach((f, i) => {
        const label = `att-${String(a + i + 1).padStart(4, '0')}`;
        attLabels.set(f.label, label);
        files.push({ kind: 'attachment', label, path: f.path, name: f.name, contentType: f.contentType });
      });
      const { rows: streamRows, bytes } = await putFiles(rec.archive_key, files);
      streamRows.forEach((s) => written.push(s.key));
      await insertStreams(c, rec.id, streamRows);

      for (const m of toAdd) {
        const atts = (Array.isArray(m.attachments) ? m.attachments : []).slice(0, 50).map((x) => ({
          name: String(x.name || 'attachment').slice(0, 255), size: Number(x.size) || null, label: x.label && attLabels.get(x.label) ? attLabels.get(x.label) : null,
        }));
        await c.query(
          `INSERT INTO chat_messages (recording_id, source_msg_id, revision, sent_at, sender_kind, sender_value, sender_name, body, body_format, event, attachments, reply_to, batch_label)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT DO NOTHING`,
          [rec.id, String(m.id).slice(0, 300), String(m.revision || '').slice(0, 100), new Date(m.sentAt).toISOString(),
            m.senderKind || null, m.senderValue != null ? String(m.senderValue).slice(0, 300) : null, m.senderName ? String(m.senderName).slice(0, 200) : null,
            String(m.body || '').slice(0, 200000), m.bodyFormat === 'html' ? 'html' : 'text', EVENTS.includes(m.event) ? m.event : 'message',
            JSON.stringify(atts), m.replyTo ? String(m.replyTo).slice(0, 300) : null, batchLabel],
        );
      }
      await addParticipants(c, rec.id, r.integrationId, r.participants, first.toISOString());
      const { rows: [span] } = await c.query('SELECT MIN(sent_at) AS a, MAX(sent_at) AS b FROM chat_messages WHERE recording_id = $1', [rec.id]);
      const { rows: [updated] } = await c.query(
        `UPDATE recordings SET start_time = LEAST(start_time, $2), end_time = GREATEST(end_time, $3),
           duration_ms = (EXTRACT(EPOCH FROM (GREATEST(end_time, $3) - LEAST(start_time, $2))) * 1000)::bigint,
           archive_bytes = archive_bytes + $4,
           archive_lock_until = NULL WHERE id = $1
           RETURNING start_time, end_time, time_zone, recorded_local_start, recorded_local_end`, [rec.id, span.a, span.b, bytes], // new files: locked by archive-lock.js
      );
      if (updated.time_zone && (updated.recorded_local_start || updated.recorded_local_end)) {
        await c.query('UPDATE recordings SET recorded_local_start = $2, recorded_local_end = $3 WHERE id = $1',
          [rec.id,
            updated.recorded_local_start && (new Date(updated.start_time).getTime() !== new Date(rec.start_time).getTime()
              ? localTime(updated.start_time, updated.time_zone) : updated.recorded_local_start),
            updated.recorded_local_end && (new Date(updated.end_time).getTime() !== new Date(rec.end_time).getTime()
              ? localTime(updated.end_time, updated.time_zone) : updated.recorded_local_end)]);
      }
      await c.query('SELECT refresh_recording_search($1)', [rec.id]);
      if (created) {
        const heldBy = await holds.applyToNewRecording(c, rec.id);
        await audit.record({
          user: null, action: 'recording.archived', targetType: 'recording', targetId: rec.uuid,
          details: { archiveKey: rec.archive_key, manifestSha256: rec.manifest_sha256, mediaType: 'chat', channel: r.channel || null, sourceRef: r.sourceRef, messages: toAdd.length, batch: batchLabel, retentionDays: pl.retention.days, legalHolds: heldBy },
        }, c);
      } else {
        await audit.record({
          user: null, action: 'recording.chat-appended', targetType: 'recording', targetId: rec.uuid,
          details: { batch: batchLabel, messages: toAdd.length, attachments: files.length - 1, sha256: streamRows[0].sha256 },
        }, c);
      }
      return { id: rec.id, uuid: rec.uuid, created, added: toAdd.length, batch: batchLabel };
    });
    if (out.added) require('./archive-lock').kick(); // WORM store: lock the new files
    return out;
  } catch (err) {
    // nothing half-written stays in the archive
    for (const k of written.reverse()) {
      if (!k.includes('/chat/') && !k.includes('/attachments/')) await store.removeTree(k).catch(() => {});
      else {
        try { await store.removeFile(k); } catch { /* best effort */ }
      }
    }
    throw err;
  }
}

module.exports = { ingest, ingestChat };
