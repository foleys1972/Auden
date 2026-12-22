'use strict';
/**
 * Search, detail and replay of recordings, always limited to the user's org scope.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { db } = require('../db');
const quality = require('./quality');
const speech = require('./speech');
const org = require('./org');
const store = require('./archive-store');
const wav = require('./wav');
const codec = require('./audio-codec');
const paths = require('../paths');
const { HttpError } = require('../http');
const callParts = require('./call-parts');

/** Query fields that add a real predicate. page, pageSize and sort do not. */
const SEARCH_FILTERS = ['q', 'from', 'to', 'orgUnitId', 'traderId', 'lineId', 'lineName', 'lineType', 'direction', 'counterparty', 'callRef', 'cli', 'dialled', 'minDurationSec', 'maxDurationSec', 'status', 'metadataStatus', 'recorderId', 'integrationId', 'mediaType', 'channel',
  // BT IPTrade turret fields (call_meta bt_*)
  'btUser', 'btTurret', 'btCallId', 'btCallType', 'btDevice', 'btSlot', 'btTalkState', 'btIntercom'];

/** Digits and a leading plus, so a CLI or dialled number matches however it was spaced. */
const phoneDigits = (v) => String(v).replace(/[^\d+]/g, '');
const like = (v) => `%${String(v).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/**
 * True when the query would constrain the list. Values that the search ignores (a quality flag
 * it does not recognise, a custom-field key it will not use) do not count, so they cannot be
 * used to read the whole catalogue.
 */
function hasSearchFilter(f) {
  if (!f) return false;
  const s = (k) => (f[k] == null ? '' : String(f[k]).trim());
  if (SEARCH_FILTERS.some((k) => s(k) !== '')) return true;
  if (s('reviewed') === 'true' || s('reviewed') === 'false') return true;
  if (s('onHold') === 'true' || s('onHold') === 'false') return true;
  if (s('quality') === 'problems' || ['ok', 'incomplete', 'late_start', 'no_audio'].includes(s('quality'))) return true;
  if (['speech', 'one_way', 'no_speech'].includes(s('speech'))) return true;
  if (/^[a-z][a-z0-9_]{0,39}$/.test(s('cfKey'))) return true;
  return false;
}

const SORTS = {
  start_desc: 'r.start_time DESC', start_asc: 'r.start_time ASC',
  // a call in parts sorts by the whole call's length
  duration_desc: 'COALESCE(cg.ms, r.duration_ms) DESC NULLS LAST', duration_asc: 'COALESCE(cg.ms, r.duration_ms) ASC NULLS LAST',
  relevance: null,
};

/**
 * @param {object} user
 * @param {import('./access').Access} access
 * @param {object} f  query filters (strings from the query string)
 * @param {{ maxPageSize?: number }} [opts]  the CSV export reads bigger pages than the browser may ask for
 */
async function search(user, access, f, opts = {}) {
  if (!hasSearchFilter(f)) throw new HttpError(400, 'Apply a search or filter before listing recordings');
  const scope = access.units('recordings.search');
  const params = [];
  const p = (v) => { params.push(v); return `$${params.length}`; };
  const where = [`r.org_unit_id = ANY(${p(scope)}::bigint[])`];
  let rank = null;
  let qs = null;

  // qIn=content: only the words spoken or written (transcripts and chat messages, weight C in refresh_recording_search),
  // not parties, numbers, line names or notes. The index still narrows the rows first; ts_filter then rechecks them.
  const contentOnly = f.qIn === 'content';
  if (f.q && f.q.trim()) {
    // search parties/refs (simple) and transcript/notes (english stemming)
    const text = f.q.trim();
    qs = p(text);
    const number = phoneDigits(text);
    const parts = contentOnly ? [
      `(r.search_tsv @@ websearch_to_tsquery('english', ${qs}) AND ts_filter(r.search_tsv, '{c}') @@ websearch_to_tsquery('english', ${qs}))`,
      `(r.search_tsv @@ websearch_to_tsquery('simple', ${qs}) AND ts_filter(r.search_tsv, '{c}') @@ websearch_to_tsquery('simple', ${qs}))`,
    ] : [
      `r.search_tsv @@ websearch_to_tsquery('simple', ${qs})`,
      `r.search_tsv @@ websearch_to_tsquery('english', ${qs})`,
      `l.name ILIKE ${p(like(text))} ESCAPE '\\'`,
    ];
    // a partial number still matches the CLI or the number dialled, spaces and symbols ignored
    if (!contentOnly && number.length >= 3) {
      const n = p(`%${number}%`);
      parts.push(`regexp_replace(coalesce(r.call_meta->>'source_caller_id', ''), '[^0-9+]', '', 'g') ILIKE ${n}`);
      parts.push(`regexp_replace(coalesce(r.call_meta->>'destination_caller_id', ''), '[^0-9+]', '', 'g') ILIKE ${n}`);
    }
    where.push(`(${parts.join(' OR ')})`);
    rank = `ts_rank(r.search_tsv, websearch_to_tsquery('english', ${qs})) + ts_rank(r.search_tsv, websearch_to_tsquery('simple', ${qs}))`;
  }
  if (f.from) where.push(`r.start_time >= ${p(f.from)}`);
  if (f.to) where.push(`r.start_time <= ${p(f.to)}`);
  if (f.orgUnitId) {
    const sub = (await org.subtreeIds(Number(f.orgUnitId))).filter((id) => scope.includes(id));
    where.push(`r.org_unit_id = ANY(${p(sub)}::bigint[])`);
  }
  // a person's communications: filed under them, or chats / meetings they took part in
  if (f.traderId) {
    const t = p(Number(f.traderId));
    where.push(`(r.trader_id = ${t} OR EXISTS (SELECT 1 FROM recording_participants rp WHERE rp.recording_id = r.id AND rp.trader_id = ${t}))`);
  }
  if (f.mediaType) where.push(`r.media_type = ${p(f.mediaType)}`);
  if (f.channel) where.push(`r.channel = ${p(f.channel)}`);
  // call quality: 'problems' = any flag other than ok; or one flag
  if (f.quality === 'problems') where.push("r.quality_flag IN ('incomplete', 'late_start', 'no_audio')");
  else if (['ok', 'incomplete', 'late_start', 'no_audio'].includes(f.quality)) where.push(`r.quality_flag = ${p(f.quality)}`);
  if (['speech', 'one_way', 'no_speech'].includes(f.speech)) where.push(`r.speech_flag = ${p(f.speech)}`);
  // a custom field (Integrations → Custom fields): value contains the text, case-insensitive
  if (f.cfKey && /^[a-z][a-z0-9_]{0,39}$/.test(f.cfKey)) {
    where.push(f.cfValue ? `r.custom_fields->>${p(f.cfKey)} ILIKE ${p(`%${f.cfValue}%`)}` : `r.custom_fields ? ${p(f.cfKey)}`);
  }
  if (f.lineId) where.push(`r.line_id = ${p(Number(f.lineId))}`);
  if (f.lineName && f.lineName.trim()) where.push(`l.name ILIKE ${p(like(f.lineName.trim()))} ESCAPE '\\'`);
  if (f.cli && f.cli.trim()) {
    const n = phoneDigits(f.cli) || f.cli.trim();
    where.push(`regexp_replace(coalesce(r.call_meta->>'source_caller_id', ''), '[^0-9+]', '', 'g') ILIKE ${p(`%${n}%`)}`);
  }
  if (f.dialled && f.dialled.trim()) {
    const n = phoneDigits(f.dialled) || f.dialled.trim();
    where.push(`regexp_replace(coalesce(r.call_meta->>'destination_caller_id', ''), '[^0-9+]', '', 'g') ILIKE ${p(`%${n}%`)}`);
  }
  if (f.lineType) where.push(`l.type = ${p(f.lineType)}`);
  // BT IPTrade: the turret user (group UserID or a participant's login), turret, the turret's call id, call type,
  // device, DDI slot and talk state — contains the text, case-insensitive (lists such as "DDI, Intercom" match either)
  const bt = (key, cols) => {
    const v = f[key] == null ? '' : String(f[key]).trim();
    if (!v) return;
    const x = p(like(v));
    where.push(`(${cols.map((c) => `r.call_meta->>'${c}' ILIKE ${x} ESCAPE '\\'`).join(' OR ')})`);
  };
  bt('btUser', ['bt_user_id', 'bt_logins']);
  bt('btTurret', ['bt_turret_id']);
  bt('btCallId', ['bt_call_ids']);
  bt('btCallType', ['bt_call_types']);
  bt('btDevice', ['bt_devices']);
  bt('btSlot', ['bt_slots']);
  bt('btTalkState', ['bt_talk_states']);
  bt('btIntercom', ['bt_intercom_groups']);
  if (f.direction) where.push(`r.direction = ${p(f.direction)}`);
  if (f.counterparty) where.push(`r.counterparty ILIKE ${p(`%${f.counterparty}%`)}`);
  if (f.callRef) {
    // also the call metadata's identifiers: native Call-IDs, Cisco GUID and call references, the platform call id
    const v = p(f.callRef);
    const ids = ['native_call_id', 'native_id', 'cisco_guid', 'platform_call_id', 'cisco_id_nearend', 'cisco_id_farend', 'session_id']
      .map((k) => `r.call_meta @> jsonb_build_object('${k}', ${v}::text)`).join(' OR ');
    where.push(`(r.call_ref = ${v} OR r.sip_call_id = ${v} OR r.uuid::text = ${v} OR ${ids})`);
  }
  if (f.minDurationSec) where.push(`r.duration_ms >= ${p(Number(f.minDurationSec) * 1000)}`);
  if (f.maxDurationSec) where.push(`r.duration_ms <= ${p(Number(f.maxDurationSec) * 1000)}`);
  if (f.status) where.push(`r.status = ${p(f.status)}`);
  if (f.metadataStatus) where.push(`r.metadata_status = ${p(f.metadataStatus)}`);
  if (f.recorderId) where.push(`r.recorder_id = ${p(Number(f.recorderId))}`);
  if (f.integrationId) where.push(`r.integration_id = ${p(Number(f.integrationId))}`);
  const me = Number(user.id); // integer from the session, safe to inline
  if (f.reviewed === 'true') where.push(`EXISTS (SELECT 1 FROM recording_reviews v WHERE v.recording_id = r.id AND v.user_id = ${me})`);
  if (f.reviewed === 'false') where.push(`NOT EXISTS (SELECT 1 FROM recording_reviews v WHERE v.recording_id = r.id AND v.user_id = ${me})`);
  if (f.onHold === 'true') where.push('EXISTS (SELECT 1 FROM legal_hold_items i JOIN legal_holds h ON h.id = i.hold_id WHERE i.recording_id = r.id AND h.status = \'active\')');
  if (f.onHold === 'false') where.push('NOT EXISTS (SELECT 1 FROM legal_hold_items i JOIN legal_holds h ON h.id = i.hold_id WHERE i.recording_id = r.id AND h.status = \'active\')');

  const pageSize = Math.min(Math.max(Number(f.pageSize) || 50, 1), opts.maxPageSize || 500);
  const page = Math.max(Number(f.page) || 1, 1);
  let order = SORTS[f.sort] || SORTS.start_desc;
  if ((f.sort === 'relevance' || !f.sort) && rank) order = `${rank} DESC, r.start_time DESC`;
  else if (f.sort === 'relevance') order = SORTS.start_desc;
  order += ', r.id DESC'; // ties (same start) keep one order, so paging neither repeats nor skips a row

  const joins = `LEFT JOIN lines l ON l.id = r.line_id
    LEFT JOIN traders t ON t.id = r.trader_id
    LEFT JOIN recorders rc ON rc.id = r.recorder_id
    LEFT JOIN integrations ig ON ig.id = r.integration_id
    JOIN org_units o ON o.id = r.org_unit_id`;
  // one row per call: the parts of a call moved between loggers (call_group) are listed once, as the first part that
  // matches, with the whole call's times (services/call-parts.js)
  const pick = `SELECT DISTINCT ON (COALESCE(r.call_group, r.id::text)) r.id FROM recordings r ${joins}
    WHERE ${where.join(' AND ')} ORDER BY COALESCE(r.call_group, r.id::text), r.start_time, r.id`;
  const from = `FROM recordings r ${joins}
    LEFT JOIN LATERAL (SELECT COUNT(*)::int AS parts, min(x.start_time) AS s, max(x.end_time) AS e,
        (extract(epoch FROM max(x.end_time) - min(x.start_time)) * 1000)::bigint AS ms
      FROM recordings x WHERE x.call_group = r.call_group AND x.org_unit_id = ANY($1::bigint[])) cg ON r.call_group IS NOT NULL
    WHERE r.id IN (${pick})`;
  const [{ rows: [{ total }] }, { rows }] = await Promise.all([
    db().query(`SELECT COUNT(*)::int AS total FROM (${pick}) x`, params),
    db().query(
      `SELECT r.id, r.uuid,
              CASE WHEN cg.parts > 1 THEN cg.s ELSE r.start_time END AS start_time,
              CASE WHEN cg.parts > 1 THEN cg.e ELSE r.end_time END AS end_time,
              CASE WHEN cg.parts > 1 THEN cg.ms ELSE r.duration_ms END AS duration_ms,
              COALESCE(cg.parts, 1) AS parts, r.time_zone, r.site_unit_id,
              CASE WHEN cg.parts > 1 AND cg.s <> r.start_time THEN NULL ELSE r.recorded_local_start END AS recorded_local_start,
              r.direction, r.local_party, r.remote_party,
              r.counterparty, r.call_ref, r.status, r.retention_until, r.integrity_status, r.metadata_status,
              r.call_meta->>'source_caller_id' AS cli, r.call_meta->>'destination_caller_id' AS dialled,
              r.call_meta->>'bt_user_id' AS bt_user, r.call_meta->>'bt_turret_id' AS bt_turret, r.call_meta->>'bt_call_types' AS bt_call_types,
              r.media_type, r.channel, r.subject, r.quality_flag, r.end_reason, r.speech_flag, r.archive_format, r.custom_fields,
              CASE WHEN r.quality_flag IS NOT NULL AND r.quality_flag <> 'ok' THEN r.quality - 'speech' END AS quality_brief,
              (SELECT COUNT(*)::int FROM chat_messages m WHERE m.recording_id = r.id) AS message_count,
              l.id AS line_id, l.name AS line_name, l.type AS line_type,
              t.id AS trader_id, t.display_name AS trader_name, o.id AS org_unit_id, o.name AS org_unit_name,
              rc.id AS recorder_id, rc.name AS recorder_name, ig.id AS integration_id, ig.name AS integration_name,
              -- the router(s) the call came through, named as the live view names them (by the address each router reports)
              (SELECT string_agg(DISTINCT rt.name, ', ' ORDER BY rt.name) FROM recorders rt
                WHERE rt.role = 'router' AND rt.status->>'sipAddress' = ANY(r.router_hops)) AS router_name,
              (SELECT COUNT(*)::int FROM legal_hold_items i JOIN legal_holds h ON h.id = i.hold_id
                WHERE i.recording_id = r.id AND h.status = 'active') AS active_holds,
              EXISTS (SELECT 1 FROM recording_reviews v WHERE v.recording_id = r.id AND v.user_id = ${me}) AS reviewed_by_me
              ${qs ? `, ts_headline('english', concat_ws(' … ', (SELECT string_agg(s.text, ' … ' ORDER BY s.start_ms)
                  FROM transcript_segments s WHERE s.recording_id = r.id), (SELECT string_agg(CASE WHEN m.body_format = 'html' THEN regexp_replace(m.body, '<[^>]+>', ' ', 'g') ELSE m.body END, ' … ' ORDER BY m.sent_at, m.id)
                  FROM chat_messages m WHERE m.recording_id = r.id)),
                  websearch_to_tsquery('english', ${qs}),
                  'StartSel=[[, StopSel=]], MaxFragments=2, MaxWords=18, MinWords=6') AS snippet` : ''}
       ${from} ORDER BY ${order} LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`,
      params,
    ),
  ]);
  // what this user may do with each row (rights are per org unit)
  for (const row of rows) {
    row.quality_reason = quality.explain(row.quality_brief);
    row.end_reason_text = quality.ended(row.end_reason);
    row.speech_reason = speech.explain(row.speech_flag);
    delete row.quality_brief;
    // the matching words, only where they matched in the conversation itself, and only for someone allowed to read it:
    // transcripts need "Read transcripts", chat text "Play recordings and read chats"
    if (row.snippet !== undefined) {
      const mayRead = row.media_type === 'chat' ? access.can('recordings.replay', row.org_unit_id) : access.can('recordings.transcript', row.org_unit_id);
      if (!mayRead || !String(row.snippet || '').includes('[[')) row.snippet = null;
      else row.snippet_source = row.media_type === 'chat' ? 'chat' : 'transcript';
    }
    row.can = {
      replay: access.can('recordings.replay', row.org_unit_id),
      export: access.can('exports.create', row.org_unit_id),
      hold: access.can('holds.manage', row.org_unit_id),
    };
  }
  return { total, page, pageSize, rows };
}

/** Full detail, or null if missing / out of scope. */
async function get(access, id) {
  const scope = access.units('recordings.search');
  const { rows: [r] } = await db().query(
    `SELECT r.*, l.name AS line_name, l.type AS line_type, t.display_name AS trader_name, t.login AS trader_login,
            o.name AS org_unit_name, ig.name AS integration_name, rc.name AS recorder_name, su.name AS site_name,
            (SELECT string_agg(DISTINCT rt.name, ', ' ORDER BY rt.name) FROM recorders rt
              WHERE rt.role = 'router' AND rt.status->>'sipAddress' = ANY(r.router_hops)) AS router_name
     FROM recordings r LEFT JOIN lines l ON l.id = r.line_id LEFT JOIN traders t ON t.id = r.trader_id
     JOIN org_units o ON o.id = r.org_unit_id LEFT JOIN integrations ig ON ig.id = r.integration_id
     LEFT JOIN recorders rc ON rc.id = r.recorder_id LEFT JOIN org_units su ON su.id = r.site_unit_id
     WHERE r.id = $1 AND r.org_unit_id = ANY($2::bigint[])`, [id, scope],
  );
  if (!r) return null;
  delete r.search_tsv;
  const [streams, transcript, holdRows, path_, reviews, enrich] = await Promise.all([
    db().query('SELECT id, label, role, participant_aor, participant_name, size_bytes, duration_ms, sha256, sample_rate, codec, kind, file_name, content_type, file_key FROM recording_streams WHERE recording_id = $1 ORDER BY kind, label', [id]),
    db().query('SELECT stream_label, speaker, start_ms, end_ms, text, confidence FROM transcript_segments WHERE recording_id = $1 ORDER BY start_ms', [id]),
    db().query(
      `SELECT h.id, h.name, h.case_ref, h.status, h.created_at, i.added_at FROM legal_hold_items i
       JOIN legal_holds h ON h.id = i.hold_id WHERE i.recording_id = $1 ORDER BY h.id`, [id],
    ),
    org.ancestors(r.org_unit_id),
    db().query(
      `SELECT v.user_id, v.reviewed_at, u.username, u.display_name FROM recording_reviews v
       JOIN users u ON u.id = v.user_id WHERE v.recording_id = $1 ORDER BY v.reviewed_at`, [id],
    ),
    db().query(
      `SELECT e.match_rule, e.created_at, e.before, e.after, i.name AS integration_name, s.call_ref, s.login, s.turret,
              s.local_extension, s.remote_extension, s.direction, s.states
       FROM recording_enrichments e LEFT JOIN integrations i ON i.id = e.integration_id LEFT JOIN source_calls s ON s.id = e.source_call_id
       WHERE e.recording_id = $1 ORDER BY e.created_at`, [id],
    ),
  ]);
  const [participants, messages] = await Promise.all([
    db().query(
      `SELECT p.kind, p.value, p.display_name, p.internal, p.trader_id, t.display_name AS trader_name
       FROM recording_participants p LEFT JOIN traders t ON t.id = p.trader_id WHERE p.recording_id = $1
       ORDER BY p.internal DESC NULLS LAST, COALESCE(p.display_name, p.value)`, [id],
    ),
    r.media_type === 'chat'
      ? db().query(
        `SELECT id, source_msg_id, revision, sent_at, sender_kind, sender_value, sender_name, body, body_format, event, attachments, reply_to, batch_label
         FROM chat_messages WHERE recording_id = $1 ORDER BY sent_at, id LIMIT 20000`, [id],
      )
      : { rows: [] },
  ]);
  // where the archive keeps this recording (a folder on the server, or an S3 bucket), for people who look after the archive
  const archiveRoot = access.can('archive.view', r.org_unit_id) ? await store.location(r.archive_store).catch(() => null) : null;
  return {
    ...r,
    quality_reason: quality.explain(r.quality),
    end_reason_text: quality.ended(r.end_reason),
    speech_reason: speech.explain(r.quality && r.quality.speech),
    archive_root: archiveRoot,
    manifest_key: `${r.archive_key}/metadata.json`,
    org_path: path_.map((a) => a.name).reverse(),
    streams: streams.rows.filter((s) => s.kind === 'audio'),
    files: streams.rows.filter((s) => s.kind !== 'audio'),
    participants: participants.rows,
    messages: messages.rows,
    transcript: transcript.rows,
    holds: holdRows.rows,
    reviews: reviews.rows,
    enrichments: enrich.rows,
    // other recordings of the same call (a call moved to another logger mid-call is recorded in segments)
    segments: r.sip_call_id ? (await db().query(
      `SELECT id, uuid, start_time, end_time, duration_ms, end_reason, (call_meta->>'segment') AS segment FROM recordings
       WHERE sip_call_id = $1 AND id <> $2 AND integration_id IS NOT DISTINCT FROM $3 AND org_unit_id = ANY($4::bigint[])
         AND start_time BETWEEN $5::timestamptz - interval '36 hours' AND $5::timestamptz + interval '36 hours' ORDER BY start_time`,
      [r.sip_call_id, r.id, r.integration_id, scope, r.start_time],
    )).rows : [],
    // a long call cut into recordings of a set length: the previous and next recording of it
    split: r.call_meta && r.call_meta.split_index ? await (async () => {
      const i = Number(r.call_meta.split_index);
      const { rows: near } = await db().query(
        `SELECT id, start_time, duration_ms, (call_meta->>'split_index')::int AS part FROM recordings
         WHERE sip_call_id = $1 AND integration_id IS NOT DISTINCT FROM $2 AND org_unit_id = ANY($3::bigint[]) AND call_meta ? 'split_index'
           AND (call_meta->>'split_index')::int IN ($4, $5) AND start_time BETWEEN $6::timestamptz - interval '36 hours' AND $6::timestamptz + interval '36 hours'
         ORDER BY start_time`, [r.sip_call_id, r.integration_id, scope, i - 1, i + 1, r.start_time],
      );
      return { part: i, every: r.call_meta.split_every_minutes || null, prev: near.find((x) => x.part === i - 1) || null, next: near.find((x) => x.part === i + 1) || null };
    })() : null,
    // a call moved between loggers: all its parts as one call (timeline, transcript on the call's clock)
    call: await (async () => {
      const call = await callParts.partsOf(r, scope);
      if (call) call.transcript = await callParts.transcript(call);
      return call;
    })(),
    // custom field values with their labels, in the integration's order (values whose field was deleted are still shown)
    custom_fields_list: await (async () => {
      const values = r.custom_fields || {};
      if (!Object.keys(values).length) return [];
      const { rows: defs } = await db().query('SELECT key, label, source, path FROM integration_fields WHERE integration_id = $1 ORDER BY position, id', [r.integration_id]);
      const sources = (r.call_meta && r.call_meta.customSources) || {};
      const known = defs.filter((d) => values[d.key] !== undefined).map((d) => ({ key: d.key, label: d.label, value: values[d.key], from: sources[d.key] || `${d.source}: ${d.path}` }));
      const orphan = Object.keys(values).filter((k) => !defs.some((d) => d.key === k)).map((k) => ({ key: k, label: k, value: values[k], from: sources[k] || null }));
      return [...known, ...orphan];
    })(),
    permissions: access.at(r.org_unit_id),
  };
}

/**
 * Stereo playback copy of a call (left = local party, right = remote party), built a few seconds of audio at a time
 * with asynchronous file access: a multi-day hoot call needs no more memory than a short call, and building it does
 * not hold up the console. A stereo PCM archive is played straight from the archive (no copy).
 */
const CHUNK_FRAMES = 8000 * 10;
async function buildStereo(metas, out) {
  const rate = metas[0].info.sampleRate;
  const frames = Math.max(...metas.map((m) => m.info.dataBytes >> 1));
  const fhs = await Promise.all(metas.map((m) => fs.promises.open(m.file, 'r')));
  const outFh = await fs.promises.open(out, 'w');
  try {
    await outFh.write(wav.header(frames * 4, rate, 2), 0, 44, 0);
    const bufs = metas.map(() => Buffer.alloc(CHUNK_FRAMES * 2));
    const outBuf = Buffer.alloc(CHUNK_FRAMES * 4);
    for (let f0 = 0; f0 < frames; f0 += CHUNK_FRAMES) {
      const n = Math.min(CHUNK_FRAMES, frames - f0);
      const got = await Promise.all(metas.map(async (m, i) => {
        const avail = Math.max(0, Math.min(n, (m.info.dataBytes >> 1) - f0));
        if (avail > 0) await fhs[i].read(bufs[i], 0, avail * 2, m.info.dataOffset + f0 * 2);
        return avail;
      }));
      const r = metas.length > 1 ? 1 : 0; // one stream (a mono mix): the same audio in both ears
      for (let k = 0; k < n; k++) {
        outBuf.writeInt16LE(k < got[0] ? bufs[0].readInt16LE(k * 2) : 0, k * 4);
        outBuf.writeInt16LE(k < got[r] ? bufs[r].readInt16LE(k * 2) : 0, k * 4 + 2);
      }
      await outFh.write(outBuf, 0, n * 4, 44 + f0 * 4);
    }
  } finally {
    await Promise.all([...fhs, outFh].map((h) => h.close()));
  }
}

const sha256File = (file) => new Promise((resolve, reject) => {
  const h = crypto.createHash('sha256');
  fs.createReadStream(file, { highWaterMark: 1 << 20 }).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
});

/** Playback copies being built: two people pressing play on the same call share one build. */
const building = new Map();
/** Archived stereo files already checked and served as they are: seeking (a range request each) does not re-hash them. */
const ready = new Map(); // key → { file, at }
const READY_MS = 60 * 60 * 1000; // as long as a replay link

/**
 * The file to play: a stereo WAV, left = local party, right = remote party.
 * Source hashes are checked while preparing it; a mismatch marks the recording as failed integrity.
 * @returns {Promise<{file:string}|{error:string, status:number}>}
 */
async function replayFile(rec, verifyHashes) {
  if (rec.status !== 'archived') return { status: 410, error: `recording is ${rec.status}` };
  const audio = rec.streams.filter((s) => (s.kind || 'audio') === 'audio');
  if (!audio.length) return { status: 404, error: 'this record has no audio (chat)' };
  const cached = path.join(paths.cacheDir(), `${rec.uuid}.wav`);
  if (fs.existsSync(cached)) return { file: cached };
  const key = `${rec.uuid}:${verifyHashes ? 1 : 0}`;
  const r = ready.get(key);
  if (r && Date.now() - r.at < READY_MS && fs.existsSync(r.file)) return { file: r.file };
  if (!building.has(key)) {
    building.set(key, prepare(rec, audio, cached, verifyHashes).then((out) => {
      if (out.file && out.file !== cached) ready.set(key, { file: out.file, at: Date.now() });
      return out;
    }).finally(() => building.delete(key)));
  }
  return building.get(key);
}

async function prepare(rec, audio, cached, verifyHashes) {
  // the archived files, hash-checked as stored (whatever their encoding), then decoded to 16-bit PCM if needed
  const local = audio.find((s) => s.role === 'local') || audio[0];
  const remote = audio.find((s) => s.role === 'remote' && s !== local) || audio.find((s) => s !== local);
  const srcs = [local, remote].filter(Boolean);
  const tmpFiles = [];
  try {
    const metas = [];
    for (const s of srcs) {
      const { rows: [row] } = await db().query('SELECT file_key, codec FROM recording_streams WHERE id = $1', [s.id]);
      const file = await store.abs(row.file_key);
      if (!fs.existsSync(file)) return { status: 500, error: `archived audio missing: ${row.file_key}` };
      if (verifyHashes && (await sha256File(file)) !== s.sha256) {
        await db().query("UPDATE recordings SET integrity_status = 'failed', integrity_checked_at = now() WHERE id = $1", [rec.id]);
        return { status: 409, error: `integrity check failed for ${row.file_key} — file does not match its archived hash` };
      }
      const pcmOut = path.join(paths.cacheDir(), `${rec.uuid}.${s.id}.${process.pid}.pcm.wav`);
      const pcm = await codec.toPcm(file, row.codec, pcmOut);
      if (pcm === pcmOut) tmpFiles.push(pcmOut);
      const info = wav.info(pcm);
      if (info.bits !== 16 || info.channels > 2) return { status: 500, error: `unsupported audio format in ${row.file_key}` };
      metas.push({ s, file: pcm, info, key: row.file_key, archived: pcm === file });
    }
    if (verifyHashes) await db().query("UPDATE recordings SET integrity_status = 'ok', integrity_checked_at = now() WHERE id = $1", [rec.id]);

    if (metas.length === 1 && metas[0].info.channels === 2) {
      // one stereo file (TX left, RX right): the archived file itself plays, or the decoded copy becomes the cache
      if (metas[0].archived) return { file: metas[0].file };
      await fs.promises.rename(metas[0].file, cached);
      tmpFiles.length = 0;
      return { file: cached };
    }
    // one file per side (or one mono mix): built into stereo, a chunk at a time
    if (metas.some((m) => m.info.channels !== 1)) return { status: 500, error: 'unsupported mix of mono and stereo audio' };
    if (metas.some((m) => m.info.sampleRate !== metas[0].info.sampleRate)) return { status: 500, error: 'the sides have different sample rates' };
    const tmp = `${cached}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      await buildStereo(metas, tmp);
      await fs.promises.rename(tmp, cached);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
    return { file: cached };
  } finally {
    for (const f of tmpFiles) fs.rmSync(f, { force: true });
  }
}

/**
 * The whole call a recording is part of, as one stereo WAV (its parts joined on the call's timeline). Every part's
 * files are hash-checked like a single recording's when asked. Null when the recording is not part of a moved call.
 * @param {object} rec  get()
 */
async function replayCallFile(rec, verifyHashes) {
  if (!rec.call || rec.call.parts.length < 2) return null;
  const out = await callParts.replayCall(rec.call, async (p) => {
    const { rows: streams } = await db().query('SELECT id, label, role, sha256, kind FROM recording_streams WHERE recording_id = $1 ORDER BY kind, label', [p.id]);
    return replayFile({ ...p, streams: streams.filter((s) => s.kind === 'audio') }, verifyHashes);
  });
  return out;
}

/** Waveform overviews being computed (by cache file). */
const peaking = new Map();

/**
 * The waveform overview of a playback file (wav.peaks), cached beside the replay cache and recomputed if the
 * file it came from changes. Keyed by the replay file's name, or the recording when the archived file itself plays.
 * @param {string} file  from replayFile / replayCallFile
 */
async function replayPeaks(rec, file) {
  const inCache = path.dirname(path.resolve(file)) === path.resolve(paths.cacheDir());
  const name = inCache ? path.basename(file, path.extname(file)) : rec.uuid;
  const out = path.join(paths.cacheDir(), `peaks-${name}.json`);
  const st = await fs.promises.stat(file);
  const stamp = `${st.size}:${st.mtimeMs}`;
  try {
    const c = JSON.parse(await fs.promises.readFile(out, 'utf8'));
    if (c.stamp === stamp) return c.peaks;
  } catch { /* not cached yet */ }
  if (!peaking.has(out)) {
    peaking.set(out, wav.peaks(file).then(async (p) => {
      const tmp = `${out}.${process.pid}.tmp`;
      await fs.promises.writeFile(tmp, JSON.stringify({ stamp, peaks: p }));
      await fs.promises.rename(tmp, out);
      return p;
    }).finally(() => peaking.delete(out)));
  }
  return peaking.get(out);
}

function dropReplayCache(uuid) {
  callParts.dropCache(uuid);
  fs.rmSync(path.join(paths.cacheDir(), `peaks-${uuid}.json`), { force: true });
  for (const k of [...ready.keys()]) if (k.startsWith(`${uuid}:`)) ready.delete(k);
  const f = path.join(paths.cacheDir(), `${uuid}.wav`);
  if (fs.existsSync(f)) fs.rmSync(f, { force: true });
}

/** The recorders and sources that captured recordings this user can search (for the search filters). */
async function sources(access) {
  const scope = access.units('recordings.search');
  const q = (col, table) => db().query(
    `SELECT x.id, x.name, COUNT(*)::int AS recordings FROM recordings r JOIN ${table} x ON x.id = r.${col}
     WHERE r.org_unit_id = ANY($1::bigint[]) GROUP BY x.id, x.name ORDER BY x.name`, [scope],
  );
  const [{ rows: recorders }, { rows: integrations }, { rows: customFields }] = await Promise.all([q('recorder_id', 'recorders'), q('integration_id', 'integrations'),
    // searchable custom fields of integrations with recordings in scope (one entry per key)
    db().query(`SELECT DISTINCT ON (f.key) f.key, f.label FROM integration_fields f
      WHERE f.searchable AND EXISTS (SELECT 1 FROM recordings r WHERE r.integration_id = f.integration_id AND r.org_unit_id = ANY($1::bigint[])) ORDER BY f.key, f.id`, [scope])]);
  // BT IPTrade SIPREC set up: the search offers the turret fields
  const { rows: [{ bt }] } = await db().query("SELECT EXISTS (SELECT 1 FROM integrations WHERE type IN ('bt_siprec', 'bt_vrcommand')) AS bt");
  return { recorders, integrations, customFields, bt };
}

module.exports = { search, hasSearchFilter, get, replayFile, replayCallFile, replayPeaks, dropReplayCache, sources, _buildStereo: buildStereo };
