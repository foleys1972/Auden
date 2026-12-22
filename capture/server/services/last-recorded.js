'use strict';
/**
 * Last-recorded report: for each person (trader), when they were last recorded on each kind of interaction.
 *
 * A recording counts for a person when they are its trader or a matched participant (chats and meetings imported
 * from Teams, Zoom, Bloomberg …). Columns are interaction types: the recording channel (SIPREC, Cisco BiB, Teams
 * chat …) or, grouped by media, Call / Video meeting / Chat.
 *
 * A cell is "expected" when the person has a current identity on an integration that has produced recordings of that
 * type: there, no recording at all is shown as "never recorded" rather than "not applicable". Everything is limited
 * to the org units the user may search, both the people listed and the recordings counted.
 */
const { db } = require('../db');
const org = require('./org');

const BY = ['channel', 'media'];

async function report(access, f = {}) {
  let scope = access.units('recordings.search');
  if (f.orgUnitId) {
    const sub = await org.subtreeIds(Number(f.orgUnitId));
    scope = sub.filter((x) => scope.includes(x));
  }
  const by = BY.includes(f.by) ? f.by : 'channel';
  const key = by === 'media' ? 'r.media_type' : "COALESCE(r.channel, r.media_type, 'unknown')";
  const staleDays = Math.min(Math.max(Number.parseInt(f.staleDays, 10) || 7, 1), 3650);
  const includeLeavers = f.includeLeavers === 'true' || f.includeLeavers === true;
  if (!scope.length) return { by, staleDays, columns: [], rows: [], generatedAt: new Date().toISOString() };

  const [{ rows: people }, { rows: last }, { rows: expected }] = await Promise.all([
    db().query(
      `SELECT t.id, t.display_name, t.login, t.extension, t.active, t.left_at, o.name AS org_unit_name
       FROM traders t JOIN org_units o ON o.id = t.org_unit_id
       WHERE t.org_unit_id = ANY($1::bigint[]) ${includeLeavers ? '' : 'AND t.left_at IS NULL AND t.active'}
       ORDER BY t.display_name`, [scope],
    ),
    // newest recording per person and interaction type: as trader, or as a matched participant
    db().query(
      `SELECT DISTINCT ON (x.trader_id, x.k) x.trader_id, x.k, x.id, x.start_time, x.status
       FROM (
         SELECT r.trader_id, ${key} AS k, r.id, r.start_time, r.status
         FROM recordings r WHERE r.trader_id IS NOT NULL AND r.org_unit_id = ANY($1::bigint[]) AND r.status <> 'error'
         UNION ALL
         SELECT rp.trader_id, ${key} AS k, r.id, r.start_time, r.status
         FROM recording_participants rp JOIN recordings r ON r.id = rp.recording_id
         WHERE rp.trader_id IS NOT NULL AND r.org_unit_id = ANY($1::bigint[]) AND r.status <> 'error'
       ) x
       ORDER BY x.trader_id, x.k, x.start_time DESC, x.id DESC`, [scope],
    ),
    // interaction types each person is mapped for: an identity on an integration that records that type
    db().query(
      `SELECT DISTINCT i.trader_id, s.k
       FROM trader_identities i
       JOIN (SELECT DISTINCT r.integration_id, ${key} AS k FROM recordings r
             WHERE r.integration_id IS NOT NULL AND r.org_unit_id = ANY($1::bigint[])) s ON s.integration_id = i.integration_id
       WHERE i.valid_to IS NULL`, [scope],
    ),
  ]);

  const staleBefore = Date.now() - staleDays * 86400000;
  const keys = new Set([...last.map((x) => x.k), ...expected.map((x) => x.k)]);
  const byPerson = new Map();
  for (const x of last) {
    const id = Number(x.trader_id);
    if (!byPerson.has(id)) byPerson.set(id, {});
    byPerson.get(id)[x.k] = { at: x.start_time, recordingId: Number(x.id), purged: x.status === 'purged' };
  }
  const expects = new Map();
  for (const x of expected) {
    const id = Number(x.trader_id);
    if (!expects.has(id)) expects.set(id, new Set());
    expects.get(id).add(x.k);
  }

  const rows = people.map((p) => {
    const id = Number(p.id);
    const got = byPerson.get(id) || {};
    const want = expects.get(id) || new Set();
    const cells = {};
    let latest = null;
    let worst = 'ok';
    let missing = false;
    for (const k of keys) {
      const c = got[k];
      if (c) {
        const stale = new Date(c.at).getTime() < staleBefore;
        cells[k] = { ...c, state: stale ? 'stale' : 'ok' };
        if (!latest || new Date(c.at) > new Date(latest.at)) latest = { ...c, type: k };
        if (stale && want.has(k) && worst === 'ok') worst = 'stale';
      } else if (want.has(k)) {
        cells[k] = { state: 'never' };
        missing = true;
      }
    }
    // "never": no recording of any kind. "gap": recorded, but never on a type they are mapped for.
    // "stale": newest recording (or one on a mapped type) is older than staleDays.
    if (!latest) worst = 'never';
    else if (missing) worst = 'gap';
    else if (new Date(latest.at).getTime() < staleBefore && worst === 'ok') worst = 'stale';
    return {
      traderId: id, name: p.display_name, login: p.login, extension: p.extension, orgUnit: p.org_unit_name,
      left: !!p.left_at || !p.active, last: latest, cells, status: worst,
    };
  });

  let out = rows;
  if (f.show === 'stale') out = rows.filter((r) => r.status !== 'ok');
  if (f.show === 'never') out = rows.filter((r) => r.status === 'never');
  const q = String(f.q || '').trim().toLowerCase();
  if (q) out = out.filter((r) => [r.name, r.login, r.extension, r.orgUnit].some((v) => v && String(v).toLowerCase().includes(q)));

  return {
    by, staleDays, generatedAt: new Date().toISOString(),
    columns: [...keys].sort().map((k) => ({ key: k })),
    totals: {
      people: rows.length,
      ok: rows.filter((r) => r.status === 'ok').length,
      stale: rows.filter((r) => r.status === 'stale').length,
      gap: rows.filter((r) => r.status === 'gap').length,
      never: rows.filter((r) => r.status === 'never').length,
    },
    rows: out,
  };
}

module.exports = { report };
