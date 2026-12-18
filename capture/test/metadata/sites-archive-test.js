#!/usr/bin/env node
'use strict';
/**
 * Sites, people's archive folders and retention, and UTC — against the real database and archive:
 *   - the console's database connections run in UTC
 *   - a call by a person at a site is archived under <site folder>/<login>/<site-local date>/<uuid>/: a call at
 *     02:30 UTC by someone in New York goes in the previous day's folder, and the manifest gives both times
 *   - the recording keeps its site and time zone; the detail view gives the archive folder and every file's path
 *   - a person given another site gets that site's folder and time zone
 *   - retention: line → person → org unit (site included) → global default
 *   - calls with no person go under <site>/unattributed/
 * Creates a temporary site, desk and people, and removes them and their recordings afterwards (audit entries stay).
 *
 *   node test/metadata/sites-archive-test.js
 */
process.chdir(require('path').join(__dirname, '..', '..'));
const fs = require('fs');
const os = require('os');
const path = require('path');
const dbm = require('../../server/db');
const access = require('../../server/services/access');
const identities = require('../../server/services/identities');
const ingest = require('../../server/services/ingest');
const recordings = require('../../server/services/recordings');
const store = require('../../server/services/archive-store');
const org = require('../../server/services/org');
const wav = require('../../server/services/wav');

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
let fails = 0;
const check = (ok, label, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra !== '' ? ` — ${extra}` : ''}`); if (!ok) fails++; };
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'siprec-sites-'));

(async () => {
  await dbm.open(quiet);
  const db = dbm.db();
  const { rows: [tz] } = await db.query('SHOW TimeZone');
  check(tz.TimeZone === 'UTC', 'the console\'s database connections run in UTC', tz.TimeZone);

  const n = Date.now().toString(36);
  const { rows: [user] } = await db.query("SELECT * FROM users WHERE username = 'smoketest'");
  const { rows: [americas] } = await db.query("SELECT id FROM org_units WHERE type = 'region' ORDER BY id LIMIT 1");
  const { rows: [london] } = await db.query("SELECT id, archive_folder FROM org_units WHERE type = 'site' AND name = 'London'");
  const { rows: [integ] } = await db.query("SELECT * FROM integrations WHERE type = 'cisco_cucm' ORDER BY id LIMIT 1");
  const made = { units: [], traders: [], recs: [], lines: [] };
  const unit = async (parent, type, name, extra = {}) => {
    const { rows: [u] } = await db.query('INSERT INTO org_units (parent_id, type, name, time_zone, archive_folder, retention_days) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *',
      [parent, type, name, extra.tz || null, extra.folder || null, extra.retention || null]);
    made.units.unshift(u.id);
    return u;
  };
  const person = async (orgUnitId, login, extra = {}) => {
    const { rows: [t] } = await db.query('INSERT INTO traders (org_unit_id, login, display_name, site_unit_id, retention_days) VALUES ($1,$2,$3,$4,$5) RETURNING *',
      [orgUnitId, login, `Test ${login}`, extra.site || null, extra.retention || null]);
    made.traders.push(t.id);
    return t;
  };
  const tone = path.join(TMP, 'tone.wav');
  const data = Buffer.alloc(8000 * 2);
  for (let i = 0; i < 8000; i++) data.writeInt16LE(Math.round(3000 * Math.sin(i / 3)), i * 2);
  fs.writeFileSync(tone, Buffer.concat([wav.header(data.length, 8000, 1), data]));
  const archive = async (startTime, ext, extra = {}) => {
    const out = await ingest.ingest({ startTime, streams: [{ path: tone, label: '1', role: 'local' }], integrationId: integ.id,
      identities: ext ? [{ kind: 'extension', value: ext }] : [], defaultOrgUnitId: extra.orgUnitId, lineId: extra.lineId, direction: 'inbound' });
    made.recs.push(out.id);
    return (await db.query('SELECT * FROM recordings WHERE id = $1', [out.id])).rows[0];
  };

  try {
    const site = await unit(americas.id, 'site', `ZZ Test NY ${n}`, { tz: 'America/New_York', folder: `zz-test-ny-${n}`, retention: 2555 });
    const desk = await unit(site.id, 'desk', `ZZ Test desk ${n}`);
    const a = await person(desk.id, `zz.alice.${n}`);
    const b = await person(desk.id, `zz.bob.${n}`, { retention: 3650 });
    const c = await person(desk.id, `zz.carol.${n}`, { site: london.id });
    const ext = (k) => `7${n.slice(-4)}${k}`;
    await dbm.tx(async (cx) => {
      for (const [t, k] of [[a, 1], [b, 2], [c, 3]]) await identities.create(cx, { integration: integ, traderId: t.id, kind: 'extension', value: ext(k), validFrom: '2026-01-01T00:00:00Z', userId: user.id });
    });

    // 02:30 UTC on 8 Nov is 21:30 on 7 Nov in New York
    const ra = await archive('2026-11-08T02:30:00.000Z', ext(1));
    const want = `zz-test-ny-${n}/zz.alice.${n}/2026/11/07/${ra.uuid}`;
    check(ra.archive_key === want, 'archived under <site>/<login>/<site-local date>/<uuid>', ra.archive_key);
    const manifest = JSON.parse(fs.readFileSync(await store.abs(`${ra.archive_key}/metadata.json`), 'utf8'));
    check(manifest.localStartTime === '2026-11-07T21:30:00.000-05:00' && manifest.startTime === '2026-11-08T02:30:00.000Z' && manifest.timeZone === 'America/New_York'
      && manifest.site && manifest.site.name === site.name, 'the manifest gives UTC and the site\'s local time', `${manifest.startTime} / ${manifest.localStartTime}`);
    check(Number(ra.site_unit_id) === Number(site.id) && ra.time_zone === 'America/New_York', 'the recording keeps its site and time zone');
    check(ra.recorded_local_start === manifest.localStartTime && ra.recorded_local_end === manifest.localEndTime,
      'database preserves the archived local start and end including offsets');
    const dstBefore = await archive('2026-11-01T05:30:00.000Z', ext(1));
    const dstAfter = await archive('2026-11-01T06:30:00.000Z', ext(1));
    check(dstBefore.recorded_local_start === '2026-11-01T01:30:00.000-04:00' &&
      dstAfter.recorded_local_start === '2026-11-01T01:30:00.000-05:00',
    'repeated local clock times retain their different daylight-saving offsets');
    check(ra.retention_days === 2555 && /site "ZZ Test NY/.test(manifest.retention.source), 'retention from the site when the person has none', manifest.retention.source);

    const rb = await archive('2026-11-08T15:00:00.000Z', ext(2));
    const mb = JSON.parse(fs.readFileSync(await store.abs(`${rb.archive_key}/metadata.json`), 'utf8'));
    check(rb.retention_days === 3650 && /person "Test zz.bob/.test(mb.retention.source), 'a person\'s own retention comes before their org unit and site', mb.retention.source);

    const rc = await archive('2026-11-08T02:30:00.000Z', ext(3));
    check(rc.archive_key.startsWith(`${london.archive_folder}/zz.carol.${n}/2026/11/08/`) && rc.time_zone === 'Europe/London' && Number(rc.site_unit_id) === Number(london.id),
      'a person given another site: that site\'s folder and time zone (London date)', rc.archive_key);

    const { rows: [line] } = await db.query("INSERT INTO lines (org_unit_id, name, type, retention_days) VALUES ($1, $2, 'hoot', 400) RETURNING id", [desk.id, `ZZ test line ${n}`]);
    made.lines.push(line.id);
    const lineRet = await org.effectiveRetention({ lineId: line.id, orgUnitId: desk.id, traderId: b.id });
    check(lineRet.days === 400 && /line/.test(lineRet.source), 'a line\'s own retention comes before the person\'s', lineRet.source);

    const ru = await archive('2026-11-08T12:00:00.000Z', null, { orgUnitId: desk.id });
    check(ru.archive_key.startsWith(`zz-test-ny-${n}/unattributed/2026/11/08/`), 'a call with no person goes under <site>/unattributed/', ru.archive_key);

    const acc = await access.load(user.id);
    const detail = await recordings.get(acc, ra.id);
    const root = await store.root();
    check(detail.archive_root === root && detail.streams.every((s) => s.file_key && s.file_key.startsWith(`${ra.archive_key}/`)) && detail.site_name === site.name
      && fs.existsSync(path.join(root, ...detail.streams[0].file_key.split('/'))), 'the recording view gives the archive folder, the site and every file\'s path',
      `${root} · ${detail.streams.map((s) => s.file_key.slice(ra.archive_key.length + 1)).join(', ')}`);
  } finally {
    for (const id of made.recs) {
      const { rows: [r] } = await db.query('SELECT uuid, archive_key FROM recordings WHERE id = $1', [id]);
      for (const t of ['recording_streams', 'recording_participants', 'transcript_segments', 'ingest_sessions', 'legal_hold_items']) await db.query(`DELETE FROM ${t} WHERE recording_id = $1`, [id]);
      await db.query('DELETE FROM recordings WHERE id = $1', [id]);
      if (r) await store.removeTree(r.archive_key).catch(() => {});
    }
    // empty folders left in the archive by the test (site / person / date)
    const root = await store.root();
    fs.rmSync(path.join(root, `zz-test-ny-${n}`), { recursive: true, force: true });
    const lf = path.join(root, london.archive_folder || 'london');
    fs.rmSync(path.join(lf, `zz.carol.${n}`), { recursive: true, force: true });
    if (fs.existsSync(lf) && !fs.readdirSync(lf).length) fs.rmdir(lf, () => {});
    await db.query('DELETE FROM lines WHERE id = ANY($1)', [made.lines]);
    await db.query('DELETE FROM trader_identities WHERE trader_id = ANY($1)', [made.traders]);
    await db.query('DELETE FROM traders WHERE id = ANY($1)', [made.traders]);
    for (const id of made.units) await db.query('DELETE FROM org_units WHERE id = $1', [id]);
    fs.rmSync(TMP, { recursive: true, force: true });
  }
  console.log(fails ? `\n${fails} failed` : '\nall passed');
  process.exit(fails ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(2); });
