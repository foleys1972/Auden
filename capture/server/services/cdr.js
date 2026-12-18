'use strict';
/**
 * Cisco CUCM CDR import and matching.
 *
 * CUCM's CDR Repository Manager pushes CDR files (flat CSV: a header line of column names, a line of column
 * types, then one line per record; file names cdr_<cluster>_<node>_<YYYYMMDDHHMM>_<seq>) to a "billing server".
 * Point that at a folder the console can read (e.g. an SFTP server on the console host writing into it) and set
 * the folder on the CUCM integration (Settings → CDR folder). Every column is kept (cdr_records.fields).
 *
 * Matching is exact: a Built-in-Bridge recording carries the recorded phone's call leg reference (x-refci,
 * call_meta.cisco_id_nearend), which is the CDR's origLegCallIdentifier when the recorded phone placed the call,
 * or destLegIdentifier when it received it. That gives what the recording legs cannot: who placed the call
 * (direction, recorded party), both parties' numbers, devices and IP addresses, transfers and forwarding, and the
 * ending cause. A match updates the recording's call metadata, direction and CDR custom fields, and is recorded
 * in recording_enrichments and the audit trail. The archived manifest is write-once and stays as it was.
 */
const fs = require('fs');
const path = require('path');
const { db, tx } = require('../db');
const audit = require('./audit');
const customFields = require('./custom-fields');
const { macOf } = require('./call-meta');

const Q850 = {
  0: 'no error', 1: 'unallocated number', 3: 'no route to destination', 16: 'normal call clearing', 17: 'user busy', 18: 'no user responding',
  19: 'no answer', 21: 'call rejected', 22: 'number changed', 27: 'destination out of order', 28: 'invalid number format', 31: 'normal, unspecified',
  34: 'no circuit available', 38: 'network out of order', 41: 'temporary failure', 42: 'switching equipment congestion', 47: 'resource unavailable',
  58: 'bearer capability not available', 63: 'service or option not available', 65: 'bearer capability not implemented', 88: 'incompatible destination',
  102: 'recovery on timer expiry', 111: 'protocol error', 127: 'interworking, unspecified',
};
const causeText = (v) => {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Q850[n] ? `${n} (${Q850[n]})` : String(v);
};

/** One CSV line, with quoted fields. */
function csvLine(line) {
  const out = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { out.push(cur); cur = ''; } else cur += ch;
  }
  out.push(cur);
  return out;
}

/** Parses a CUCM CDR file. Records of other types (e.g. CMR quality records, cdrRecordType 2) are skipped. */
function parse(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) return []; // an empty file
  const names = csvLine(lines[0]).map((x) => x.trim());
  if (!names.includes('globalCallID_callId')) throw new Error('not a CUCM CDR file (no globalCallID_callId column)');
  if (lines.length < 2) return [];
  // the second line holds column types (INTEGER, VARCHAR(…)); skip it when present
  const start = /^(INTEGER|VARCHAR|UNIQUEIDENTIFIER|SMALLINT|BIGINT|CHAR)/i.test(csvLine(lines[1])[0] || '') ? 2 : 1;
  const out = [];
  for (const l of lines.slice(start)) {
    const v = csvLine(l);
    const rec = Object.fromEntries(names.map((n, i) => [n, v[i] === undefined ? '' : v[i]]));
    if (rec.cdrRecordType && String(rec.cdrRecordType) !== '1') continue;
    out.push(rec);
  }
  return out;
}

const epoch = (v) => (v && Number(v) > 0 ? new Date(Number(v) * 1000) : null);
/** CUCM IPv4 in the old integer columns is little-endian; the *Ipv4v6Addr columns are plain text. */
const ipOf = (text, int) => {
  if (text && /\d+\.\d+\.\d+\.\d+|:/.test(text)) return text;
  const n = Number(int);
  if (!int || !Number.isFinite(n) || n === 0) return null;
  const u = n >>> 0;
  return [u & 255, (u >>> 8) & 255, (u >>> 16) & 255, (u >>> 24) & 255].join('.');
};
const isPhone = (d) => /^(SEP|CSF|BOT|TCT|TAB|CIPC|ATA|AN)/i.test(d || '');

function toRow(f) {
  return {
    pkid: f.pkid || `${f.globalCallID_callManagerId}:${f.globalCallID_callId}:${f.origLegCallIdentifier}:${f.destLegIdentifier}:${f.dateTimeOrigination}`,
    global_call_id: f.globalCallID_callId ? `${f.globalCallID_callManagerId || ''}:${f.globalCallID_callId}` : null,
    orig_leg: f.origLegCallIdentifier || null,
    dest_leg: f.destLegIdentifier || f.destLegCallIdentifier || null,
    originated_at: epoch(f.dateTimeOrigination),
    connected_at: epoch(f.dateTimeConnect),
    disconnected_at: epoch(f.dateTimeDisconnect),
    duration_s: f.duration !== undefined && f.duration !== '' ? Number(f.duration) : null,
    calling_number: f.callingPartyNumber || null,
    original_called: f.originalCalledPartyNumber || null,
    final_called: f.finalCalledPartyNumber || null,
    last_redirect: f.lastRedirectDn || null,
    orig_device: f.origDeviceName || null,
    dest_device: f.destDeviceName || null,
  };
}

/** Imports one file's records. @returns {{records:number, inserted:number[]}} new row ids */
async function importText(integrationId, text, fileName) {
  const recs = parse(text);
  const inserted = [];
  for (const f of recs) {
    const r = toRow(f);
    const { rows: [row] } = await db().query(
      `INSERT INTO cdr_records (integration_id, pkid, global_call_id, orig_leg, dest_leg, originated_at, connected_at, disconnected_at, duration_s,
         calling_number, original_called, final_called, last_redirect, orig_device, dest_device, fields, file_name)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
       ON CONFLICT (integration_id, pkid) DO NOTHING RETURNING id`,
      [integrationId, r.pkid, r.global_call_id, r.orig_leg, r.dest_leg, r.originated_at, r.connected_at, r.disconnected_at, r.duration_s,
        r.calling_number, r.original_called, r.final_called, r.last_redirect, r.orig_device, r.dest_device, f, fileName || null],
    );
    if (row) inserted.push(row.id);
  }
  return { records: recs.length, inserted };
}

/* ------------------------------------------------------------------ matching and enrichment */

const REC_COLS = 'id, uuid, integration_id, start_time, direction, call_meta, custom_fields, cdr_record_id, metadata_status';

async function enrich(c, rec, cdr) {
  const f = cdr.fields;
  const m = { ...(rec.call_meta || {}) };
  const na = { ...(m.notAvailable || {}) };
  const recordedIsOrig = String(m.cisco_id_nearend) === String(cdr.orig_leg);
  // the near (recorded) and far sides as the recording knew them
  const near = { name: m.source_name, user: m.source_user_id };
  const far = { name: m.destination_name, user: m.destination_user_id };
  const orig = recordedIsOrig ? near : far;
  const dest = recordedIsOrig ? far : near;
  const origIp = ipOf(f.origIpv4v6Addr, f.origIpAddr);
  const destIp = ipOf(f.destIpv4v6Addr, f.destIpAddr);
  Object.assign(m, {
    source_caller_id: cdr.calling_number || m.source_caller_id,
    source_name: orig.name || null,
    source_user_id: orig.user || null,
    source_device: cdr.orig_device || null,
    source_eth: macOf(cdr.orig_device),
    source_ip: origIp,
    destination_caller_id: cdr.final_called || cdr.original_called || m.destination_caller_id,
    destination_name: dest.name || null,
    destination_user_id: dest.user || null,
    destination_device: cdr.dest_device || null,
    destination_eth: macOf(cdr.dest_device),
    destination_ip: destIp,
    recorded_party: recordedIsOrig ? 0 : 1,
    recorded_cid: recordedIsOrig ? cdr.calling_number : (cdr.final_called || cdr.original_called),
    direction_id: isPhone(cdr.orig_device) && isPhone(cdr.dest_device) ? 'internal' : recordedIsOrig ? 'outbound' : 'inbound',
    cause_id: [causeText(f.origCause_value), causeText(f.destCause_value)].filter(Boolean).join(' / ') || m.cause_id,
    referred_by: cdr.last_redirect || (cdr.original_called && cdr.final_called && cdr.original_called !== cdr.final_called ? cdr.original_called : null),
    refer_to: cdr.original_called && cdr.final_called && cdr.original_called !== cdr.final_called ? cdr.final_called : null,
    cdr: {
      pkid: cdr.pkid, globalCallId: cdr.global_call_id, originated: cdr.originated_at, connected: cdr.connected_at, disconnected: cdr.disconnected_at,
      durationS: cdr.duration_s, originalCalledNumber: cdr.original_called, finalCalledNumber: cdr.final_called, lastRedirectNumber: cdr.last_redirect,
      origCause: causeText(f.origCause_value), destCause: causeText(f.destCause_value), huntPilot: f.huntPilotDN || null,
      origRedirectReason: f.origCalledPartyRedirectReason || null, lastRedirectReason: f.lastRedirectRedirectReason || null,
      callingPartition: f.callingPartyNumberPartition || null, calledPartition: f.finalCalledPartyNumberPartition || null, file: cdr.file_name,
    },
  });
  if (!m.source_user_id) m.source_user_id = null;
  if (!m.destination_user_id) m.destination_user_id = null;
  // what was "not available" from the recording legs may be known now
  for (const k of Object.keys(na)) if (m[k] !== null && m[k] !== undefined && m[k] !== '') delete na[k];
  if (!m.referred_by) na.referred_by = 'no transfer or forwarding in the CDR';
  if (!m.refer_to) na.refer_to = 'no transfer or forwarding in the CDR';
  for (const k of ['source_eth', 'destination_eth']) if (!m[k]) na[k] = 'the device is not a Cisco phone (SEP device)';
  delete na.recorded_party;
  delete na.direction_id;
  m.notAvailable = na;
  // custom fields mapped to CDR columns
  const defs = await customFields.definitions(rec.integration_id, c);
  const cf = customFields.evaluate(defs, ['cdr'], { cdr: f });
  m.customSources = { ...(m.customSources || {}), ...cf.sources };
  const direction = m.direction_id === 'internal' ? 'internal' : m.direction_id;
  await c.query(
    `UPDATE recordings SET call_meta = $2, direction = $3, custom_fields = custom_fields || $4::jsonb, cdr_record_id = $5, metadata_status = 'enriched' WHERE id = $1`,
    [rec.id, m, direction, JSON.stringify(cf.values), cdr.id],
  );
  const before = { direction: rec.direction, metadata_status: rec.metadata_status, custom_fields: rec.custom_fields };
  const after = { direction, metadata_status: 'enriched', recorded_party: m.recorded_party, custom_fields: { ...(rec.custom_fields || {}), ...cf.values } };
  await c.query(
    'INSERT INTO recording_enrichments (recording_id, cdr_record_id, integration_id, match_rule, before, after) VALUES ($1,$2,$3,$4,$5,$6)',
    [rec.id, cdr.id, rec.integration_id, recordedIsOrig ? 'cdr origLegCallIdentifier' : 'cdr destLegIdentifier', before, after],
  );
  await c.query('SELECT refresh_recording_search($1)', [rec.id]);
  await audit.record({
    user: null, action: 'recording.enriched', targetType: 'recording', targetId: rec.uuid,
    details: { source: 'cucm cdr', cdr: cdr.pkid, globalCallId: cdr.global_call_id, recordedParty: m.recorded_party, direction, customFields: cf.values },
  }, c);
}

/** A CDR record arrived: find the recordings of its call legs (both parties may be recorded). @returns matched count */
async function matchCdr(cdrId) {
  return tx(async (c) => {
    const { rows: [cdr] } = await c.query('SELECT * FROM cdr_records WHERE id = $1', [cdrId]);
    if (!cdr) return 0;
    let n = 0;
    for (const leg of [cdr.orig_leg, cdr.dest_leg].filter(Boolean)) {
      const { rows } = await c.query(
        `SELECT ${REC_COLS} FROM recordings
         WHERE integration_id = $1 AND cdr_record_id IS NULL AND call_meta @> jsonb_build_object('cisco_id_nearend', $2::text)
           AND start_time BETWEEN $3::timestamptz - interval '15 minutes' AND COALESCE($4::timestamptz, $3::timestamptz + interval '12 hours') + interval '15 minutes'
         FOR UPDATE`,
        [cdr.integration_id, String(leg), cdr.originated_at || new Date(0), cdr.disconnected_at],
      );
      for (const rec of rows) { await enrich(c, rec, cdr); n++; }
    }
    return n;
  });
}

/** A recording was archived: its CDR may already be here. @returns true if matched */
async function matchRecording(recordingId) {
  const { rows: [rec] } = await db().query(`SELECT ${REC_COLS} FROM recordings WHERE id = $1`, [recordingId]);
  const leg = rec && rec.call_meta && rec.call_meta.cisco_id_nearend;
  if (!leg || rec.cdr_record_id) return false;
  const { rows: [cdr] } = await db().query(
    `SELECT id FROM cdr_records WHERE integration_id = $1 AND (orig_leg = $2 OR dest_leg = $2)
       AND $3::timestamptz BETWEEN COALESCE(originated_at, $3::timestamptz) - interval '15 minutes' AND COALESCE(disconnected_at, originated_at + interval '12 hours', $3::timestamptz) + interval '15 minutes'
     ORDER BY originated_at DESC LIMIT 1`, [rec.integration_id, String(leg), rec.start_time],
  );
  return cdr ? (await matchCdr(cdr.id)) > 0 : false;
}

/* ------------------------------------------------------------------ the folder */

/** Reads new CDR files from an integration's folder; files are moved to processed/ (or failed/). */
async function importFolder(integ, log) {
  const folder = integ.config.cdrFolder;
  const st = { state: 'ok', folder, lastRunAt: new Date().toISOString(), files: 0, records: 0, matched: 0, error: null, lastFile: (integ.cdr_status || {}).lastFile || null };
  try {
    if (!folder || !fs.existsSync(folder)) throw new Error(`CDR folder not found: ${folder}`);
    const files = fs.readdirSync(folder, { withFileTypes: true }).filter((d) => d.isFile() && /^cdr_/i.test(d.name)).map((d) => d.name).sort();
    for (const name of files.slice(0, 200)) {
      const file = path.join(folder, name);
      const done = (sub) => {
        const dir = path.join(folder, sub);
        fs.mkdirSync(dir, { recursive: true });
        if (integ.config.cdrAfter === 'Delete' && sub === 'processed') fs.rmSync(file, { force: true });
        else fs.renameSync(file, path.join(dir, name));
      };
      try {
        const out = await importText(integ.id, fs.readFileSync(file, 'utf8'), name);
        for (const id of out.inserted) st.matched += await matchCdr(id);
        st.files++;
        st.records += out.records;
        st.lastFile = name;
        done('processed');
      } catch (err) {
        st.state = 'error';
        st.error = `${name}: ${err.message}`;
        log.warn({ integration: integ.name, file: name, err: err.message }, 'CDR file could not be read — moved to failed/');
        try { done('failed'); } catch { /* leave it */ }
      }
    }
  } catch (err) {
    st.state = 'error';
    st.error = err.message;
  }
  await db().query('UPDATE integrations SET cdr_status = $2 WHERE id = $1', [integ.id, st]);
  return st;
}

async function runOnce(log) {
  const { rows } = await db().query(
    "SELECT id, name, config, cdr_status FROM integrations WHERE type = 'cisco_cucm' AND enabled AND (config->>'cdrEnabled')::boolean IS TRUE",
  );
  const out = [];
  for (const integ of rows) out.push(await importFolder(integ, log));
  return out;
}

function start(log) {
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try { await runOnce(log); } catch (err) { log.error({ err: err.message }, 'CDR import pass failed'); } finally { busy = false; }
  }, 15000);
}

module.exports = { parse, importText, importFolder, matchCdr, matchRecording, runOnce, start, causeText, ipOf };
