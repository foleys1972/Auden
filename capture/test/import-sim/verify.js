#!/usr/bin/env node
'use strict';
/**
 * Checks what the import server archived from the simulator, through the console API (as the lab admin).
 *   node test/import-sim/verify.js
 */
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const bcrypt = require(path.join(ROOT, 'node_modules/bcryptjs'));
const { Pool } = require(path.join(ROOT, 'node_modules/pg'));
const cfg = require(path.join(ROOT, 'server/config'));

const CONSOLE = 'http://127.0.0.1:3040';
let failures = 0;
const check = (ok, label, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? ` — ${extra}` : ''}`); if (!ok) failures++; };

(async () => {
  const pool = new Pool({ connectionString: cfg.get('postgres.connectionString') });
  await pool.query("UPDATE users SET password_hash = $1, must_change_password = false, failed_logins = 0, locked_until = NULL WHERE username = 'smoketest'", [await bcrypt.hash('Smoke-test-password-123', 10)]);
  let ck = '';
  const call = async (m, u, b, raw = false) => {
    const r = await fetch(`${CONSOLE}${u}`, { method: m, headers: { ...(b ? { 'Content-Type': 'application/json' } : {}), ...(ck ? { Cookie: ck } : {}) }, body: b ? JSON.stringify(b) : undefined });
    const sc = r.headers.get('set-cookie'); if (sc) ck = sc.split(';')[0];
    if (raw) return r;
    const data = await r.json().catch(() => null);
    if (r.status >= 400) throw new Error(`${m} ${u} → ${r.status} ${data && data.error}`);
    return data;
  };
  await call('POST', '/api/auth/login', { username: 'smoketest', password: 'Smoke-test-password-123' });
  const ints = (await call('GET', '/api/integrations')).integrations.filter((i) => /\(simulator\)$/.test(i.name) && i.importer_id);
  const by = Object.fromEntries(ints.map((i) => [i.type, i]));

  const list = async (q) => (await call('GET', `/api/recordings?pageSize=200&${q}`)).rows;
  const zoom = await list(`integrationId=${by.zoom.id}`);
  const gen = await list(`integrationId=${by.genesys_cloud.id}`);
  const teams = await list(`integrationId=${by.ms_teams.id}`);
  const bbg = await list(`integrationId=${by.bloomberg.id}`);
  const ch = (rows, c) => rows.filter((r) => r.channel === c);
  check(ch(zoom, 'zoom_meeting').length === 2, 'Zoom: 2 completed meetings archived, the one still processing skipped', `${ch(zoom, 'zoom_meeting').length}`);
  check(ch(zoom, 'zoom_phone').length === 1, 'Zoom Phone: 1 call recording');
  check(ch(zoom, 'zoom_chat').length === 2, 'Zoom Team Chat: channel + 1:1 (the DM seen from both users is one record)', `${ch(zoom, 'zoom_chat').length}`);
  check(ch(gen, 'genesys_voice').length === 2, 'Genesys: 2 voice recordings incl. the one that was not ready on the first pass', `${ch(gen, 'genesys_voice').length}`);
  check(ch(gen, 'genesys_chat').length === 1, 'Genesys: web chat transcript');
  check(teams.length === 2, 'Teams: group chat + channel', `${teams.length}`);
  check(ch(bbg, 'bloomberg_ib').length === 1 && ch(bbg, 'bloomberg_msg').length === 1, 'Bloomberg: 1 IB room-day + 1 MSG');

  // meeting detail: audio stream, transcript, originals
  const mtg = ch(zoom, 'zoom_meeting').find((r) => r.subject === 'Swap confirmation with Carol');
  const md = await call('GET', `/api/recordings/${mtg.id}`);
  check(md.streams.length === 1 && md.streams[0].sample_rate === 16000, 'meeting: one 16 kHz audio stream for replay');
  check(md.transcript.length === 2 && md.transcript[0].speaker === 'Alice Trader', 'meeting: VTT transcript imported with speakers');
  check(md.files.some((f) => f.file_name.endsWith('-audio.m4a')) && md.files.some((f) => f.file_name.endsWith('.vtt')) && md.files.some((f) => f.file_name.includes('meeting-chat')), 'meeting: original M4A, VTT and in-meeting chat archived');
  check(!md.files.some((f) => /\.mp4$/.test(f.file_name)), 'meeting: video not kept (keepVideo off)');
  check(md.trader_name && md.participants.some((p) => p.value === 'carol@client.example'), 'meeting: filed under the host, external participant listed', md.trader_name);
  const vo = ch(zoom, 'zoom_meeting').find((r) => r.subject === 'Video only meeting');
  check(vo && vo.media_type === 'voice', 'video-only meeting: audio extracted, archived as voice');

  // search
  const s1 = await call('GET', `/api/recordings?q=${encodeURIComponent('five year swap')}`);
  check(s1.rows.some((r) => r.id === mtg.id), 'full-text search finds the meeting by transcript text');
  const s2 = await call('GET', `/api/recordings?q=gilts`);
  check(s2.rows.some((r) => r.channel === 'bloomberg_ib'), 'full-text search finds Bloomberg IB chat text');
  const s3 = await call('GET', '/api/recordings?mediaType=chat&pageSize=200');
  check(s3.rows.every((r) => r.media_type === 'chat') && s3.total >= 6, 'type filter: chats only', `${s3.total}`);

  // phone: stereo split into local/remote
  const ph = await call('GET', `/api/recordings/${ch(zoom, 'zoom_phone')[0].id}`);
  check(ph.streams.length === 2 && ph.streams.some((s) => s.role === 'local') && ph.direction === 'inbound', 'Zoom Phone: two channels, local/remote, inbound', `${ph.streams.map((s) => s.role)}`);
  const rp = await call('POST', `/api/recordings/${ph.id}/replay`, {});
  const audio = await call('GET', rp.url, undefined, true);
  check(audio.status === 200 && audio.headers.get('content-type') === 'audio/wav', 'Zoom Phone: replays through the normal player');

  // Teams chat: append, edit, delete, html
  const tc = teams.find((r) => r.subject === 'Bund futures');
  const td = await call('GET', `/api/recordings/${tc.id}`);
  check(td.messages.length === 5, 'Teams: 4 messages + 1 appended later on the same record', `${td.messages.length}`);
  check(td.files.filter((f) => f.kind === 'chat').length === 2, 'Teams: two write-once delivery batches archived');
  check(td.messages.some((m) => m.event === 'edited') && td.messages.some((m) => m.event === 'deleted'), 'Teams: edited and deleted messages kept and labelled');
  check(td.participants.some((p) => p.value === 'g-ext' && p.internal === false), 'Teams: external member marked external');
  check(td.trader_name, 'Teams: filed under the monitored user', td.trader_name);

  // Bloomberg: attachment from the tar bundle, participants, ids stable
  const ib = await call('GET', `/api/recordings/${ch(bbg, 'bloomberg_ib')[0].id}`);
  const att = ib.files.find((f) => f.kind === 'attachment');
  check(ib.messages.length === 7 && !!att, 'Bloomberg IB: 7 events (2 identical messages kept apart) and the attachment file', `${ib.messages.length}`);
  const dl = await call('GET', `/api/recordings/${ib.id}/files/${att.id}`, undefined, true);
  const text = await dl.text();
  check(dl.status === 200 && text.includes('UKT 10y'), 'Bloomberg IB: attachment downloads, hash-checked');
  check(ib.participants.find((p) => p.value === 'HTRADER1').internal === true && ib.participants.find((p) => p.value === 'JDEALER7').internal === false, 'Bloomberg: internal/external by firm number');

  // integrity
  for (const r of [mtg, tc, ch(bbg, 'bloomberg_ib')[0], ch(gen, 'genesys_voice')[0]]) {
    const v = await call('POST', `/api/recordings/${r.id}/verify`, {});
    check(v.ok, `integrity verify OK: ${r.channel}`, `${v.checks.length} files`);
  }

  // participant search: a person finds chats they were in
  const ada = md.trader_id;
  const s4 = await call('GET', `/api/recordings?traderId=${ada}&pageSize=200`);
  check(s4.rows.some((r) => r.channel === 'zoom_chat'), 'person filter includes chats they took part in');

  // import status on the integrations
  for (const i of ints) {
    const d = await call('GET', `/api/integrations/${i.id}`);
    check(['up'].includes(d.health.state), `import health ${i.name}`, d.health.label);
  }

  // duplicates: nothing archived twice
  const { rows: dups } = await pool.query("SELECT integration_id, source_ref, COUNT(*) FROM recordings WHERE source_ref IS NOT NULL GROUP BY 1,2 HAVING COUNT(*) > 1");
  check(dups.length === 0, 'no item archived twice');
  await pool.end();
  console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
  process.exit(failures ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(2); });
