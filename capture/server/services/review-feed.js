'use strict';
/**
 * What Auden Review reads from Auden Capture: call metadata, the archive location of the audio,
 * the transcript, and chat text. Audio is streamed from the archive; it is not copied into Review.
 * A review server sees the org unit it was approved into, and the units under it.
 */
const { db, tx } = require('../db');
const org = require('./org');
const recordings = require('./recordings');
const audit = require('./audit');
const settings = require('./settings');
const { HttpError } = require('../http');

const MEDIA = ['voice', 'video', 'chat'];
const phoneDigits = (v) => String(v).replace(/[^\d+]/g, '');
const like = (v) => `%${String(v).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** Words, quoted phrases, AND, OR, NOT and parentheses. Adjacent words mean AND. */
function wordAst(text) {
  const re = /"([^"]*)"|\(|\)|\bAND\b|\bOR\b|\bNOT\b|[^\s()"]+/gi;
  const tokens = [];
  let m;
  while ((m = re.exec(text))) {
    const raw = m[0];
    const upper = raw.toUpperCase();
    if (raw.startsWith('"')) {
      const words = String(m[1] || '').split(/[^A-Za-z0-9]+/).filter(Boolean);
      if (words.length) tokens.push({ t: 'phrase', words });
    } else if (raw === '(' || raw === ')') tokens.push({ t: raw });
    else if (upper === 'AND' || upper === 'OR' || upper === 'NOT') tokens.push({ t: upper });
    else String(raw).split(/[^A-Za-z0-9]+/).filter(Boolean).forEach((w) => tokens.push({ t: 'word', w }));
  }
  let i = 0;
  const peek = () => tokens[i];
  const eat = () => tokens[i++];
  const isFactor = (tok) => tok && (tok.t === 'word' || tok.t === 'phrase' || tok.t === '(' || tok.t === 'NOT');
  function expr() {
    let left = term();
    while (peek() && peek().t === 'OR') {
      eat();
      const right = term();
      left = right ? { op: '|', left, right } : left;
    }
    return left;
  }
  function term() {
    let left = factor();
    while (peek() && (peek().t === 'AND' || isFactor(peek()))) {
      if (peek().t === 'AND') eat();
      const right = factor();
      if (!right) break;
      left = left ? { op: '&', left, right } : right;
    }
    return left;
  }
  function factor() {
    const tok = peek();
    if (!tok) return null;
    if (tok.t === 'NOT') {
      eat();
      const inner = factor();
      return inner ? { op: '!', value: inner } : null;
    }
    if (tok.t === '(') {
      eat();
      const inner = expr();
      if (peek() && peek().t === ')') eat();
      return inner;
    }
    if (tok.t === 'word') { eat(); return { op: 'word', w: tok.w }; }
    if (tok.t === 'phrase') { eat(); return { op: 'phrase', words: tok.words }; }
    return null;
  }
  return expr();
}

/** SQL tsquery for one text-search config. `bind` adds a parameter and returns its placeholder. */
function tsSql(node, config, bind) {
  if (!node) return '';
  if (node.op === 'word') return `websearch_to_tsquery('${config}', ${bind(node.w)})`;
  if (node.op === 'phrase') return `websearch_to_tsquery('${config}', ${bind(`"${node.words.join(' ')}"`)})`;
  if (node.op === '!') {
    const inner = tsSql(node.value, config, bind);
    return inner ? `!!(${inner})` : '';
  }
  const left = tsSql(node.left, config, bind);
  const right = tsSql(node.right, config, bind);
  if (!left || !right) return left || right;
  return `(${left} ${node.op === '|' ? '||' : '&&'} ${right})`;
}

async function scopeOf(recorder) {
  return org.subtreeIds(Number(recorder.org_unit_id));
}

function inScope(scope) {
  return scope.length ? scope : [-1];
}

async function list(recorder, q) {
  const scope = inScope(await scopeOf(recorder));
  const params = [scope];
  const p = (v) => { params.push(v); return `$${params.length}`; };
  const where = [`r.org_unit_id = ANY($1::bigint[])`, `r.status = 'archived'`];
  const text = String(q.q || '').trim();
  const user = String(q.user || '').trim();
  const line = String(q.line || '').trim();
  const cli = String(q.cli || '').trim();
  const dialled = String(q.dialled || '').trim();
  // one person exactly (Oversight's People view): the recordings they are the trader on, or a matched participant in
  const traderId = q.traderId !== undefined && q.traderId !== '' ? Number(q.traderId) : null;
  if (traderId !== null && (!Number.isSafeInteger(traderId) || traderId <= 0)) throw new HttpError(400, 'bad traderId');
  if (traderId) {
    const x = p(traderId);
    where.push(`(r.trader_id = ${x} OR EXISTS (SELECT 1 FROM recording_participants rp WHERE rp.recording_id = r.id AND rp.trader_id = ${x}))`);
  }
  if (text) {
    // Words in the transcript and the chat. AND, OR, NOT and quotes are kept; two words with no operator mean AND.
    const ast = wordAst(text);
    const simple = tsSql(ast, 'simple', p);
    const english = tsSql(ast, 'english', p);
    if (simple && english) where.push(`(r.search_tsv @@ ${simple} OR r.search_tsv @@ ${english})`);
    else {
      const qs = p(text);
      where.push(`(r.search_tsv @@ websearch_to_tsquery('simple', ${qs}) OR r.search_tsv @@ websearch_to_tsquery('english', ${qs}))`);
    }
  }
  if (user) {
    const x = p(like(user));
    where.push(`(t.display_name ILIKE ${x} ESCAPE '\\' OR t.login ILIKE ${x} ESCAPE '\\'
      OR r.local_party ILIKE ${x} ESCAPE '\\' OR r.remote_party ILIKE ${x} ESCAPE '\\' OR r.counterparty ILIKE ${x} ESCAPE '\\'
      OR EXISTS (SELECT 1 FROM recording_participants rp WHERE rp.recording_id = r.id
        AND (rp.display_name ILIKE ${x} ESCAPE '\\' OR rp.value ILIKE ${x} ESCAPE '\\')))`);
  }
  if (line) where.push(`l.name ILIKE ${p(like(line))} ESCAPE '\\'`);
  if (cli) {
    const n = phoneDigits(cli) || cli;
    where.push(`regexp_replace(coalesce(r.call_meta->>'source_caller_id', ''), '[^0-9+]', '', 'g') ILIKE ${p(`%${n}%`)}`);
  }
  if (dialled) {
    const n = phoneDigits(dialled) || dialled;
    where.push(`regexp_replace(coalesce(r.call_meta->>'destination_caller_id', ''), '[^0-9+]', '', 'g') ILIKE ${p(`%${n}%`)}`);
  }
  if (q.from) where.push(`r.start_time >= ${p(q.from)}`);
  if (q.to) where.push(`r.start_time <= ${p(q.to)}`);
  const scan = q.afterId !== undefined;
  if (scan) {
    if (!/^\d+$/.test(String(q.afterId)) || !Number.isSafeInteger(Number(q.afterId))) {
      throw new HttpError(400, 'bad afterId');
    }
    where.push(`r.id > ${p(Number(q.afterId))}`);
  }
  if (!scan && !q.from && !q.to && !text && !user && !traderId && !line && !cli && !dialled) where.push(`r.start_time >= now() - interval '24 hours'`);
  if (MEDIA.includes(q.mediaType)) where.push(`r.media_type = ${p(q.mediaType)}`);
  const limit = Math.min(Math.max(Number(q.limit) || 50, 1), 200);
  const offset = Math.min(Math.max(Number.parseInt(q.offset, 10) || 0, 0), 100000);
  const { rows } = await db().query(
    `SELECT r.id, r.uuid, r.media_type, r.channel, r.subject, r.start_time, r.end_time, r.duration_ms,
            r.direction, r.local_party, r.remote_party, r.counterparty, r.archive_key, r.archive_store,
            r.call_meta->>'source_caller_id' AS cli, r.call_meta->>'destination_caller_id' AS dialled,
            r.trader_id, t.display_name AS trader_name, t.login AS trader_login, l.name AS line_name, l.type AS line_type,
            r.quality_flag,
            left((SELECT string_agg(s.text, ' ' ORDER BY s.start_ms) FROM transcript_segments s WHERE s.recording_id = r.id), 4000) AS transcript,
            (SELECT COUNT(*)::int FROM chat_messages m WHERE m.recording_id = r.id) AS message_count
     FROM recordings r
     LEFT JOIN traders t ON t.id = r.trader_id
     LEFT JOIN lines l ON l.id = r.line_id
     WHERE ${where.join(' AND ')}
     ORDER BY ${scan ? 'r.id ASC' : 'r.start_time DESC, r.id DESC'}
     LIMIT ${limit} OFFSET ${offset}`,
    params,
  );
  return {
    recordings: rows, hasMore: rows.length === limit, nextOffset: offset + rows.length,
    ...(scan ? { scanAfterId: Number(q.afterId) } : {}),
  };
}

/**
 * People Oversight can look up: traders in this node's part of the organisation whose name, login, extension or a
 * current identity (phone number, e-mail, chat handle) matches. Most recently recorded first.
 */
async function people(recorder, q) {
  const scope = inScope(await scopeOf(recorder));
  const text = String(q.q || '').trim();
  if (text.length < 2) return { people: [] };
  const x = like(text);
  const digits = phoneDigits(text);
  const { rows } = await db().query(
    `SELECT t.id, t.display_name, t.login, t.extension, t.active, o.name AS org_unit_name,
            (SELECT max(r.start_time) FROM recordings r WHERE r.trader_id = t.id) AS last_recorded_at,
            (SELECT string_agg(DISTINCT i.value, ', ') FROM trader_identities i WHERE i.trader_id = t.id AND i.valid_to IS NULL
               AND (i.value ILIKE $2 ESCAPE '\\' OR ($3::text <> '' AND regexp_replace(i.value, '[^0-9+]', '', 'g') ILIKE '%' || $3 || '%'))) AS matched_identity
     FROM traders t JOIN org_units o ON o.id = t.org_unit_id
     WHERE t.org_unit_id = ANY($1::bigint[])
       AND (t.display_name ILIKE $2 ESCAPE '\\' OR t.login ILIKE $2 ESCAPE '\\' OR t.extension ILIKE $2 ESCAPE '\\'
         OR EXISTS (SELECT 1 FROM trader_identities i WHERE i.trader_id = t.id AND i.valid_to IS NULL
           AND (i.value ILIKE $2 ESCAPE '\\' OR ($3::text <> '' AND regexp_replace(i.value, '[^0-9+]', '', 'g') ILIKE '%' || $3 || '%'))))
     ORDER BY t.active DESC, last_recorded_at DESC NULLS LAST, t.display_name
     LIMIT 20`,
    [scope, x, digits && digits.length >= 3 ? digits : ''],
  );
  return { people: rows.map((r) => ({ ...r, id: Number(r.id) })) };
}

async function load(recorder, id) {
  const recId = Number(id);
  if (!Number.isInteger(recId) || recId <= 0) throw new HttpError(400, 'bad recording id');
  const scope = inScope(await scopeOf(recorder));
  const { rows: [r] } = await db().query(
    `SELECT r.id, r.uuid, r.media_type, r.channel, r.subject, r.start_time, r.end_time, r.duration_ms, r.status,
            r.direction, r.local_party, r.remote_party, r.counterparty, r.archive_key, r.archive_store, r.archive_format,
            r.call_meta, r.custom_fields, r.notes, t.display_name AS trader_name, t.login AS trader_login, o.name AS org_unit_name
     FROM recordings r LEFT JOIN traders t ON t.id = r.trader_id JOIN org_units o ON o.id = r.org_unit_id
     WHERE r.id = $1 AND r.org_unit_id = ANY($2::bigint[])`,
    [recId, scope],
  );
  if (!r) throw new HttpError(404, 'Recording not found');
  const [streams, transcript, messages] = await Promise.all([
    db().query(
      `SELECT id, label, role, kind, file_key, file_name, content_type, duration_ms, size_bytes, sha256
       FROM recording_streams WHERE recording_id = $1 ORDER BY kind, label`, [recId],
    ),
    db().query(
      `SELECT stream_label, speaker, start_ms, end_ms, text, confidence
       FROM transcript_segments WHERE recording_id = $1 ORDER BY start_ms`, [recId],
    ),
    r.media_type === 'chat'
      ? db().query(
        `SELECT source_msg_id, sent_at, sender_name, sender_value, body, event
         FROM chat_messages WHERE recording_id = $1 ORDER BY sent_at, id LIMIT 20001`, [recId],
      )
      : { rows: [] },
  ]);
  await audit.record({
    user: null, action: r.media_type === 'chat' ? 'recording.chat-read' : 'recording.viewed',
    targetType: 'recording', targetId: r.uuid,
    details: { reviewer: recorder.name, messages: messages.rows.length },
  });
  return {
    ...r,
    manifestKey: `${r.archive_key}/metadata.json`,
    transcriptKey: `${r.archive_key}/transcript.json`,
    streams: streams.rows.filter((s) => s.kind === 'audio'),
    transcript: transcript.rows,
    messages: messages.rows.slice(0, 20000),
    messagesTruncated: messages.rows.length > 20000,
  };
}

async function audio(recorder, id) {
  const rec = await load(recorder, id);
  if (rec.media_type === 'chat' || !rec.streams.length) return { status: 400, error: 'This record has no audio' };
  const { verifyOnReplay } = await settings.get('archive');
  const out = await recordings.replayFile(rec, verifyOnReplay);
  if (!out.error) {
    await audit.record({
      user: null, action: 'recording.replay', targetType: 'recording', targetId: rec.uuid,
      details: { reviewer: recorder.name },
    });
  }
  return out;
}

/**
 * Puts Auden Capture calls on one legal hold for a Review case.
 * Retention will not purge them, and the archive lock follows the hold.
 */
async function preserve(recorder, body) {
  const ids = [...new Set((body.recordingIds || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 200);
  if (!ids.length) throw new HttpError(400, 'Choose at least one call');
  const caseRef = String(body.caseRef || '').trim().slice(0, 100);
  if (!caseRef) throw new HttpError(400, 'A case is required');
  const name = String(body.name || 'Auden Review case').trim().slice(0, 200) || 'Auden Review case';
  const scope = inScope(await scopeOf(recorder));
  const holds = require('./holds');
  const out = await tx(async (c) => {
    const { rows } = await c.query(
      `SELECT id, status FROM recordings WHERE id = ANY($1::bigint[]) AND org_unit_id = ANY($2::bigint[])`,
      [ids, scope],
    );
    const found = new Set(rows.map((r) => Number(r.id)));
    const live = rows.filter((r) => r.status !== 'purged').map((r) => Number(r.id));
    const purged = rows.filter((r) => r.status === 'purged').map((r) => Number(r.id));
    const missing = ids.filter((n) => !found.has(n));
    if (!live.length) return { holdId: null, preserved: [], added: 0, purged, missing };
    const { rows: [existing] } = await c.query(
      `SELECT id, scope FROM legal_holds WHERE status = 'active' AND case_ref = $1 ORDER BY id LIMIT 1 FOR UPDATE`,
      [caseRef],
    );
    let holdId;
    if (!existing) {
      const reason = `Kept for an Auden Review case. Placed by ${recorder.name}. Retention will not delete these calls while this hold is active.`;
      const { rows: [h] } = await c.query(
        `INSERT INTO legal_holds (name, case_ref, reason, scope, created_by) VALUES ($1,$2,$3,$4,NULL) RETURNING id`,
        [name, caseRef, reason, { type: 'recordings', ids: live }],
      );
      holdId = h.id;
    } else {
      holdId = existing.id;
      const prev = existing.scope && Array.isArray(existing.scope.ids) ? existing.scope.ids.map(Number) : [];
      const merged = [...new Set([...prev, ...live])];
      await c.query(
        'UPDATE legal_holds SET name = $2, scope = $3 WHERE id = $1',
        [holdId, name, { type: 'recordings', ids: merged }],
      );
    }
    const added = await holds.materialise(c, holdId, { type: 'recordings', ids: live }, scope);
    await audit.record({
      user: null, action: 'hold.review-preserved', targetType: 'legal_hold', targetId: holdId,
      details: { reviewer: recorder.name, caseRef, name, recordings: live, added },
    }, c);
    return { holdId: Number(holdId), preserved: live, added, purged, missing };
  });
  if (out.preserved.length) {
    try { require('./archive-lock').kick(); } catch { /* the regular pass applies the store hold */ }
  }
  return out;
}

/** Which of these recordings are already on an active legal hold. */
async function preservedIds(recorder, raw) {
  const ids = [...new Set(String(raw || '').split(',').map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 200);
  if (!ids.length) return { preserved: [] };
  const scope = inScope(await scopeOf(recorder));
  const { rows } = await db().query(
    `SELECT DISTINCT i.recording_id
     FROM legal_hold_items i
     JOIN legal_holds h ON h.id = i.hold_id AND h.status = 'active'
     JOIN recordings r ON r.id = i.recording_id
     WHERE i.recording_id = ANY($1::bigint[]) AND r.org_unit_id = ANY($2::bigint[])`,
    [ids, scope],
  );
  return { preserved: rows.map((r) => Number(r.recording_id)) };
}

module.exports = { list, people, load, audio, preserve, preservedIds };
