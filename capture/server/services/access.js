'use strict';
/**
 * Access control: a user holds grants (role × org unit). A grant on a unit applies to that unit
 * and everything below it. Every check is "does the user hold permission P for org unit U".
 * Permissions marked global are about the system as a whole (settings, audit, …) — holding them
 * through any grant is enough.
 */
const { db } = require('../db');

const PERMISSIONS = [
  { key: 'recordings.search', group: 'Recordings', label: 'Search recordings (metadata)', scoped: true },
  { key: 'recordings.replay', group: 'Recordings', label: 'Play recordings and read chats', scoped: true },
  { key: 'recordings.transcript', group: 'Recordings', label: 'Read transcripts', scoped: true },
  { key: 'recordings.download', group: 'Recordings', label: 'Download a recording’s audio, originals and attachments', scoped: true },
  { key: 'recordings.review', group: 'Recordings', label: 'Mark reviewed and add notes', scoped: true },
  { key: 'recordings.live', group: 'Recordings', label: 'Watch live calls and new recordings', scoped: true },
  { key: 'exports.create', group: 'Exports', label: 'Create evidence exports', scoped: true },
  { key: 'exports.approve', group: 'Exports', label: 'Approve other people’s exports', scoped: true },
  { key: 'exports.view', group: 'Exports', label: 'See all exports (not just own)', scoped: false },
  { key: 'holds.view', group: 'Legal holds', label: 'See legal holds', scoped: false },
  { key: 'holds.manage', group: 'Legal holds', label: 'Create and release legal holds', scoped: true },
  { key: 'audit.view', group: 'Oversight', label: 'Read the audit log', scoped: false },
  { key: 'archive.view', group: 'Oversight', label: 'See archive & retention status', scoped: false },
  { key: 'monitoring.view', group: 'Oversight', label: 'See estate health, alerts, call quality and node logs', scoped: false },
  { key: 'archive.manage', group: 'Administration', label: 'Verify integrity and purge expired audio', scoped: false },
  { key: 'org.view', group: 'Administration', label: 'See organisation, traders and lines', scoped: true },
  { key: 'org.manage', group: 'Administration', label: 'Change organisation, traders and lines', scoped: true },
  { key: 'users.manage', group: 'Administration', label: 'Manage users, roles and grants', scoped: true },
  { key: 'integrations.manage', group: 'Administration', label: 'Configure integrations and map identities to people', scoped: true },
  { key: 'settings.view', group: 'Administration', label: 'See system settings', scoped: false },
  { key: 'settings.manage', group: 'Administration', label: 'Change system settings', scoped: false },
  { key: 'monitoring.manage', group: 'Administration', label: 'Acknowledge alerts and configure alert and log forwarding', scoped: false },
];
const KEYS = new Set(PERMISSIONS.map((p) => p.key));

class Access {
  constructor(map, grants) {
    this.map = map; // perm -> Set(orgUnitId)
    this.grants = grants;
  }
  has(perm) { return (this.map.get(perm) || new Set()).size > 0; }
  units(perm) { return [...(this.map.get(perm) || [])]; }
  can(perm, orgUnitId) { return !!this.map.get(perm) && this.map.get(perm).has(Number(orgUnitId)); }
  held() { return [...this.map.keys()].filter((p) => this.has(p)).sort(); }
  /** permissions that apply to one org unit (global ones count everywhere) */
  at(orgUnitId) {
    return PERMISSIONS.filter((p) => (p.scoped ? this.can(p.key, orgUnitId) : this.has(p.key))).map((p) => p.key);
  }
  /** union of units the user can see in any way */
  visibleUnits() {
    const s = new Set();
    for (const set of this.map.values()) set.forEach((id) => s.add(id));
    return [...s];
  }
}

async function load(userId, client = db()) {
  const [{ rows: grants }, { rows: units }] = await Promise.all([
    client.query(
      `SELECT g.id, g.org_unit_id, o.name AS org_unit_name, r.id AS role_id, r.name AS role_name, r.permissions
       FROM user_grants g JOIN roles r ON r.id = g.role_id JOIN org_units o ON o.id = g.org_unit_id
       WHERE g.user_id = $1 ORDER BY r.name, o.name`, [userId],
    ),
    client.query('SELECT id, parent_id FROM org_units'),
  ]);
  const children = new Map();
  for (const u of units) {
    if (!children.has(u.parent_id)) children.set(u.parent_id, []);
    children.get(u.parent_id).push(u.id);
  }
  const subtree = (id) => {
    const out = [];
    const stack = [id];
    while (stack.length) { const n = stack.pop(); out.push(n); stack.push(...(children.get(n) || [])); }
    return out;
  };
  const map = new Map();
  for (const g of grants) {
    const ids = subtree(g.org_unit_id);
    for (const perm of g.permissions) {
      if (!KEYS.has(perm)) continue;
      if (!map.has(perm)) map.set(perm, new Set());
      ids.forEach((id) => map.get(perm).add(id));
    }
  }
  return new Access(map, grants.map(({ permissions, ...g }) => g));
}

module.exports = { PERMISSIONS, KEYS, Access, load };
