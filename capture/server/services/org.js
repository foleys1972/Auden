'use strict';
/**
 * Organisation tree: scoping (a user sees their org unit and everything below it)
 * and effective retention (line → person → nearest org unit override, the site included → global default).
 * Sites are org units of type 'site', with a time zone and an archive folder. A person belongs to the site above
 * them in the tree, or to the one they are given (traders.site_unit_id).
 */
const { db } = require('../db');
const settings = require('./settings');
const retentionCalendar = require('./retention-calendar');

const TYPES = ['firm', 'region', 'site', 'desk', 'team'];

async function subtreeIds(rootId, client = db()) {
  const { rows } = await client.query(
    `WITH RECURSIVE s AS (
       SELECT id FROM org_units WHERE id = $1
       UNION ALL SELECT o.id FROM org_units o JOIN s ON o.parent_id = s.id)
     SELECT id FROM s`, [rootId],
  );
  return rows.map((r) => r.id);
}

/** Ancestors from the node up to the root (node first). */
async function ancestors(id, client = db()) {
  const { rows } = await client.query(
    `WITH RECURSIVE a AS (
       SELECT id, parent_id, name, type, retention_days, time_zone, archive_folder, 0 AS depth FROM org_units WHERE id = $1
       UNION ALL SELECT o.id, o.parent_id, o.name, o.type, o.retention_days, o.time_zone, o.archive_folder, a.depth + 1
       FROM org_units o JOIN a ON o.id = a.parent_id)
     SELECT * FROM a ORDER BY depth`, [id],
  );
  return rows;
}

/** @returns {{days:number, source:string}} */
/**
 * The org units whose retention applies, nearest first: the unit and its parents, except that a person given a
 * site of their own takes that site (and what is above it) in place of the tree's.
 */
async function retentionChain(orgUnitId, siteUnitId, client) {
  const chain = orgUnitId ? await ancestors(orgUnitId, client) : [];
  if (!siteUnitId) return chain;
  const i = chain.findIndex((a) => a.type === 'site');
  const below = i >= 0 ? chain.slice(0, i) : chain.filter((a) => a.type === 'desk' || a.type === 'team');
  return [...below, ...await ancestors(siteUnitId, client)];
}

/** Retention for a recording: line → person → org unit (desk, team, site …) → global default; never below the minimum. */
async function effectiveRetention({ lineId = null, orgUnitId, traderId = null, start = new Date() }, client = db()) {
  const r = await settings.get('retention');
  const profileDays = settings.testSystem() ? 0 : retentionCalendar.calendarYearsDays(start, r.defaultYears);
  const minimumDays = Math.max(r.minimumDays, profileDays);
  const clamp = (days, source) => (days < minimumDays
    ? { days: minimumDays, source: `${source} (raised to minimum ${minimumDays})` }
    : { days, source });
  if (lineId) {
    const { rows } = await client.query('SELECT name, retention_days, org_unit_id FROM lines WHERE id = $1', [lineId]);
    if (rows[0] && rows[0].retention_days) return clamp(rows[0].retention_days, `line "${rows[0].name}"`);
    if (rows[0] && !orgUnitId) orgUnitId = rows[0].org_unit_id;
  }
  let siteUnitId = null;
  if (traderId) {
    const { rows: [t] } = await client.query('SELECT display_name, retention_days, site_unit_id FROM traders WHERE id = $1', [traderId]);
    if (t && t.retention_days) return clamp(t.retention_days, `person "${t.display_name}"`);
    siteUnitId = t ? t.site_unit_id : null;
  }
  for (const a of await retentionChain(orgUnitId, siteUnitId, client)) {
    if (a.retention_days) return clamp(a.retention_days, `${a.type} "${a.name}"`);
  }
  return clamp(Math.max(r.defaultDays, minimumDays), `global default (${r.defaultYears} calendar years)`);
}

/**
 * A person's (or an org unit's) site: the one they were given, else the nearest site above the unit.
 * @returns {Promise<{id:number, name:string, folder:string, timeZone:string, timeZoneFrom:string}|null>}
 */
async function siteOf({ orgUnitId = null, traderId = null }, client = db()) {
  let site = null;
  if (traderId) {
    const { rows: [t] } = await client.query('SELECT site_unit_id, org_unit_id FROM traders WHERE id = $1', [traderId]);
    if (t && t.site_unit_id) site = (await client.query('SELECT * FROM org_units WHERE id = $1', [t.site_unit_id])).rows[0] || null;
    if (!orgUnitId && t) orgUnitId = t.org_unit_id;
  }
  if (!site && orgUnitId) site = (await ancestors(orgUnitId, client)).find((a) => a.type === 'site') || null;
  if (!site) return null;
  const general = await settings.get('general');
  return {
    id: Number(site.id), name: site.name, folder: site.archive_folder || folderName(site.name),
    timeZone: site.time_zone || general.timezone || 'UTC', timeZoneFrom: site.time_zone ? 'site' : 'console default',
  };
}

/** A name as a folder: lower case letters, digits, dot, dash, underscore. */
function folderName(s, fallback = 'x') {
  return String(s || '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[-._]+|[-._]+$/g, '').slice(0, 63) || fallback;
}

async function rootId(client = db()) {
  const { rows } = await client.query('SELECT id FROM org_units WHERE parent_id IS NULL');
  return rows[0] ? rows[0].id : null;
}

module.exports = { TYPES, subtreeIds, ancestors, effectiveRetention, siteOf, folderName, rootId };
