'use strict';
/**
 * Users, roles (named permission sets) and grants (role × org unit).
 * Safeguards:
 *  - an admin only manages users / grants inside org units where they hold users.manage;
 *  - no privilege escalation: you can only grant (or remove) a role whose permissions you hold at that unit,
 *    only create roles containing permissions you hold, and only edit a role where it is granted if you manage
 *    those units and hold its new permissions there;
 *  - you can only edit, disable or reset the password of a user whose every grant you could have given;
 *  - at least one active user must keep users.manage on the top of the firm (no lock-out).
 */
const express = require('express');
const { db, tx } = require('../db');
const auth = require('../auth');
const audit = require('../services/audit');
const access = require('../services/access');
const settings = require('../services/settings');
const { wrap, HttpError, actor, id, str } = require('../http');

async function checkPassword(pw) {
  const { minPasswordLength } = await settings.get('security');
  if (typeof pw !== 'string' || pw.length < minPasswordLength) throw new HttpError(400, `Password must be at least ${minPasswordLength} characters`);
}

/** Someone active must still hold users.manage on the root unit. */
async function assertNotLockedOut(c) {
  const { rows: [r] } = await c.query(`
    SELECT COUNT(*)::int AS n FROM user_grants g
    JOIN roles ro ON ro.id = g.role_id JOIN users u ON u.id = g.user_id JOIN org_units o ON o.id = g.org_unit_id
    WHERE o.parent_id IS NULL AND u.active AND 'users.manage' = ANY(ro.permissions)`);
  if (r.n === 0) throw new HttpError(409, 'At least one active user must keep user management for the whole firm');
}

/** The `permissions` this admin does not hold at `orgUnitId`, i.e. that they could not have granted there. */
function beyondMe(req, orgUnitId, permissions) {
  const mine = new Set(req.access.at(orgUnitId));
  return permissions.filter((p) => access.KEYS.has(p) && !mine.has(p));
}

/**
 * An admin may only act on a user (edit, disable, reset password) whose every grant they could have given themselves:
 * otherwise managing one unit where a senior user also holds a grant would let them take over that senior account.
 */
async function assertCanActOn(req, userId) {
  const { rows } = await db().query(
    'SELECT g.org_unit_id, r.name, r.permissions FROM user_grants g JOIN roles r ON r.id = g.role_id WHERE g.user_id = $1', [userId],
  );
  for (const g of rows) {
    if (!req.access.can('users.manage', g.org_unit_id) || beyondMe(req, g.org_unit_id, g.permissions).length) {
      throw new HttpError(403, 'This user holds access you do not have — ask an administrator who manages all of it');
    }
  }
}

function validatePermissions(list) {
  if (!Array.isArray(list) || !list.length) throw new HttpError(400, 'Choose at least one permission');
  const bad = list.filter((p) => !access.KEYS.has(p));
  if (bad.length) throw new HttpError(400, `Unknown permissions: ${bad.join(', ')}`);
  return [...new Set(list)].sort();
}

module.exports = function userRoutes() {
  const r = express.Router();
  r.use(auth.need('users.manage'));
  const managed = (req) => req.access.units('users.manage');

  // ------------------------------------------------------------ catalogue & roles
  r.get('/permissions', (req, res) => res.json({ permissions: access.PERMISSIONS }));

  r.get('/roles', wrap(async (req, res) => {
    const { rows } = await db().query(
      `SELECT r.*, (SELECT COUNT(*)::int FROM user_grants g WHERE g.role_id = r.id) AS grants
       FROM roles r ORDER BY r.builtin DESC, r.name`,
    );
    res.json({ roles: rows });
  }));

  const readRole = (req, b) => {
    const permissions = validatePermissions(b.permissions);
    const missing = permissions.filter((p) => !req.access.has(p));
    if (missing.length) throw new HttpError(403, `You cannot create a role with permissions you do not hold: ${missing.join(', ')}`);
    return {
      name: str(b.name, 'name', { required: true, max: 80 }),
      description: str(b.description, 'description', { max: 500 }),
      permissions,
    };
  };

  r.post('/roles', wrap(async (req, res) => {
    const v = readRole(req, req.body || {});
    const { rows: [role] } = await db().query(
      'INSERT INTO roles (name, description, permissions) VALUES ($1,$2,$3) RETURNING *', [v.name, v.description, v.permissions],
    );
    await audit.record({ ...actor(req), action: 'role.created', targetType: 'role', targetId: role.id, details: v });
    res.status(201).json(role);
  }));

  r.put('/roles/:id', wrap(async (req, res) => {
    const roleId = id(req.params.id);
    const { rows: [before] } = await db().query('SELECT * FROM roles WHERE id = $1', [roleId]);
    if (!before) throw new HttpError(404, 'Role not found');
    if (before.builtin) throw new HttpError(400, 'Built-in roles cannot be changed — copy it into a new role instead');
    const v = readRole(req, req.body || {});
    // the change applies wherever the role is already granted: the editor must manage all of those units and hold any
    // added permission there (holding it somewhere else is not enough)
    const added = v.permissions.filter((p) => !before.permissions.includes(p));
    const { rows: granted } = await db().query('SELECT DISTINCT org_unit_id FROM user_grants WHERE role_id = $1', [roleId]);
    for (const g of granted) {
      if (!req.access.can('users.manage', g.org_unit_id)) throw new HttpError(403, 'This role is granted in org units you do not manage');
      const extra = beyondMe(req, g.org_unit_id, added);
      if (extra.length) throw new HttpError(403, `This role is granted where you do not hold: ${extra.join(', ')}`);
    }
    await tx(async (c) => {
      await c.query('UPDATE roles SET name=$2, description=$3, permissions=$4, updated_at=now() WHERE id=$1', [roleId, v.name, v.description, v.permissions]);
      await assertNotLockedOut(c);
      await audit.record({
        ...actor(req), action: 'role.updated', targetType: 'role', targetId: roleId,
        details: { name: v.name, added: v.permissions.filter((p) => !before.permissions.includes(p)), removed: before.permissions.filter((p) => !v.permissions.includes(p)) },
      }, c);
    });
    res.json({ ok: true });
  }));

  r.delete('/roles/:id', wrap(async (req, res) => {
    const roleId = id(req.params.id);
    const { rows: [role] } = await db().query(
      'SELECT r.*, (SELECT COUNT(*)::int FROM user_grants g WHERE g.role_id = r.id) AS n FROM roles r WHERE r.id = $1', [roleId],
    );
    if (!role) throw new HttpError(404, 'Role not found');
    if (role.builtin) throw new HttpError(400, 'Built-in roles cannot be deleted');
    if (role.n) throw new HttpError(409, `This role is granted ${role.n} time(s) — remove those grants first`);
    await db().query('DELETE FROM roles WHERE id = $1', [roleId]);
    await audit.record({ ...actor(req), action: 'role.deleted', targetType: 'role', targetId: roleId, details: { name: role.name } });
    res.json({ ok: true });
  }));

  // ------------------------------------------------------------ users
  r.get('/', wrap(async (req, res) => {
    const units = managed(req);
    const { rows } = await db().query(
      `SELECT u.id, u.username, u.display_name, u.email, u.org_unit_id, u.active, u.must_change_password, u.last_login_at,
              u.locked_until, u.totp_enabled, u.created_at, o.name AS org_unit_name,
              COALESCE((SELECT json_agg(json_build_object('id', g.id, 'roleId', g.role_id, 'role', ro.name, 'orgUnitId', g.org_unit_id,
                         'orgUnit', go.name) ORDER BY ro.name, go.name)
                        FROM user_grants g JOIN roles ro ON ro.id = g.role_id JOIN org_units go ON go.id = g.org_unit_id
                        WHERE g.user_id = u.id), '[]') AS grants
       FROM users u JOIN org_units o ON o.id = u.org_unit_id
       WHERE u.org_unit_id = ANY($1::bigint[])
          OR EXISTS (SELECT 1 FROM user_grants g WHERE g.user_id = u.id AND g.org_unit_id = ANY($1::bigint[]))
       ORDER BY u.username`, [units],
    );
    res.json({ users: rows.map((u) => ({ ...u, grants: u.grants.map((g) => ({ ...g, editable: units.includes(g.orgUnitId) })) })) });
  }));

  /** Validates requested grants: inside managed units, and no escalation. */
  async function readGrants(req, list) {
    if (!Array.isArray(list)) throw new HttpError(400, 'grants must be a list');
    const { rows: roles } = await db().query('SELECT id, name, permissions FROM roles');
    const byId = new Map(roles.map((x) => [x.id, x]));
    const seen = new Set();
    return list.map((g) => {
      const roleId = id(g.roleId, 'roleId');
      const orgUnitId = id(g.orgUnitId, 'orgUnitId');
      const role = byId.get(roleId);
      if (!role) throw new HttpError(400, `Role ${roleId} not found`);
      if (!req.access.can('users.manage', orgUnitId)) throw new HttpError(403, 'You can only grant access inside org units you manage');
      const extra = beyondMe(req, orgUnitId, role.permissions);
      if (extra.length) throw new HttpError(403, `You cannot grant "${role.name}" there: it includes permissions you do not hold (${extra.join(', ')})`);
      const k = `${roleId}:${orgUnitId}`;
      if (seen.has(k)) return null;
      seen.add(k);
      return { roleId, orgUnitId, role: role.name };
    }).filter(Boolean);
  }

  r.post('/', wrap(async (req, res) => {
    const b = req.body || {};
    const username = str(b.username, 'username', { required: true, max: 100 });
    if (!/^[A-Za-z0-9._@-]+$/.test(username)) throw new HttpError(400, 'username may contain letters, digits and . _ @ - only');
    const orgUnitId = id(b.orgUnitId, 'orgUnitId');
    if (!req.access.can('users.manage', orgUnitId)) throw new HttpError(403, 'You can only add users to org units you manage');
    await checkPassword(b.password);
    const grants = await readGrants(req, b.grants || []);
    const out = await tx(async (c) => {
      const { rows: [u] } = await c.query(
        `INSERT INTO users (username, display_name, email, password_hash, org_unit_id, must_change_password)
         VALUES ($1,$2,$3,$4,$5,true) RETURNING id`,
        [username, str(b.displayName, 'displayName', { required: true, max: 120 }), str(b.email, 'email', { max: 200 }),
          await auth.hashPassword(b.password), orgUnitId],
      );
      for (const g of grants) {
        await c.query('INSERT INTO user_grants (user_id, role_id, org_unit_id, created_by) VALUES ($1,$2,$3,$4)', [u.id, g.roleId, g.orgUnitId, req.user.id]);
      }
      await audit.record({ ...actor(req), action: 'user.created', targetType: 'user', targetId: u.id, details: { username, orgUnitId, grants } }, c);
      return u;
    });
    res.status(201).json({ id: out.id });
  }));

  const loadManaged = async (req) => {
    const userId = id(req.params.id);
    const { rows: [u] } = await db().query('SELECT * FROM users WHERE id = $1', [userId]);
    const units = managed(req);
    if (!u) throw new HttpError(404, 'User not found');
    const { rows: g } = await db().query('SELECT 1 FROM user_grants WHERE user_id = $1 AND org_unit_id = ANY($2::bigint[]) LIMIT 1', [userId, units]);
    if (!units.includes(u.org_unit_id) && !g.length) throw new HttpError(404, 'User not found');
    return u;
  };

  r.patch('/:id', wrap(async (req, res) => {
    const before = await loadManaged(req);
    const userId = before.id;
    await assertCanActOn(req, userId);
    const b = req.body || {};
    const next = { display_name: before.display_name, email: before.email, org_unit_id: before.org_unit_id, active: before.active };
    if ('displayName' in b) next.display_name = str(b.displayName, 'displayName', { required: true, max: 120 });
    if ('email' in b) next.email = str(b.email, 'email', { max: 200 });
    if ('orgUnitId' in b) {
      next.org_unit_id = id(b.orgUnitId, 'orgUnitId');
      if (!req.access.can('users.manage', next.org_unit_id)) throw new HttpError(403, 'You can only move users into org units you manage');
    }
    if ('active' in b) {
      if (userId === req.user.id && !b.active) throw new HttpError(400, 'You cannot disable your own account');
      next.active = !!b.active;
    }
    await tx(async (c) => {
      await c.query(
        `UPDATE users SET display_name=$2, email=$3, org_unit_id=$4, active=$5,
           locked_until = CASE WHEN $6 THEN NULL ELSE locked_until END, updated_at=now() WHERE id=$1`,
        [userId, next.display_name, next.email, next.org_unit_id, next.active, !!b.unlock],
      );
      await assertNotLockedOut(c);
      const changed = Object.fromEntries(Object.keys(next).filter((k) => next[k] !== before[k]).map((k) => [k, { from: before[k], to: next[k] }]));
      if (b.unlock) changed.unlocked = true;
      await audit.record({ ...actor(req), action: 'user.updated', targetType: 'user', targetId: userId, details: changed }, c);
    });
    res.json({ ok: true });
  }));

  /** Replaces the user's grants inside the units this admin manages; grants elsewhere are left untouched. */
  r.put('/:id/grants', wrap(async (req, res) => {
    const u = await loadManaged(req);
    const units = managed(req);
    const wanted = await readGrants(req, (req.body || {}).grants || []);
    await tx(async (c) => {
      const { rows: current } = await c.query(
        `SELECT g.id, g.role_id, g.org_unit_id, r.name AS role, r.permissions FROM user_grants g JOIN roles r ON r.id = g.role_id
         WHERE g.user_id = $1 AND g.org_unit_id = ANY($2::bigint[])`, [u.id, units],
      );
      const key = (x) => `${x.roleId ?? x.role_id}:${x.orgUnitId ?? x.org_unit_id}`;
      const wantedKeys = new Set(wanted.map(key));
      const currentKeys = new Set(current.map(key));
      const removed = current.filter((g) => !wantedKeys.has(key(g)));
      if (removed.some((g) => beyondMe(req, g.org_unit_id, g.permissions).length)) {
        throw new HttpError(403, 'You can only remove grants you could have given yourself');
      }
      const added = wanted.filter((g) => !currentKeys.has(key(g)));
      for (const g of removed) await c.query('DELETE FROM user_grants WHERE id = $1', [g.id]);
      for (const g of added) {
        await c.query('INSERT INTO user_grants (user_id, role_id, org_unit_id, created_by) VALUES ($1,$2,$3,$4)', [u.id, g.roleId, g.orgUnitId, req.user.id]);
      }
      await assertNotLockedOut(c);
      if (added.length || removed.length) {
        await audit.record({
          ...actor(req), action: 'user.grants-changed', targetType: 'user', targetId: u.id,
          details: { username: u.username, added: added.map((g) => ({ role: g.role, orgUnitId: g.orgUnitId })), removed: removed.map((g) => ({ role: g.role, orgUnitId: g.org_unit_id })) },
        }, c);
      }
    });
    res.json({ ok: true });
  }));

  r.post('/:id/reset-password', wrap(async (req, res) => {
    const u = await loadManaged(req);
    await assertCanActOn(req, u.id);
    await checkPassword(req.body && req.body.password);
    await db().query(
      'UPDATE users SET password_hash=$2, must_change_password=true, failed_logins=0, locked_until=NULL, updated_at=now() WHERE id=$1',
      [u.id, await auth.hashPassword(req.body.password)],
    );
    await auth.endSessions(u.id); // whoever knew the old password is signed out
    await audit.record({ ...actor(req), action: 'user.password-reset', targetType: 'user', targetId: u.id, details: { username: u.username } });
    res.json({ ok: true });
  }));

  /** A lost or replaced phone: turns the user's two-step sign-in off so they can set it up again, and signs them out. */
  r.post('/:id/reset-mfa', wrap(async (req, res) => {
    const u = await loadManaged(req);
    await assertCanActOn(req, u.id);
    await db().query("UPDATE users SET totp_enabled = false, totp_secret = NULL, totp_last_step = 0, totp_recovery = '[]'::jsonb, updated_at = now() WHERE id = $1", [u.id]);
    await auth.endSessions(u.id);
    await audit.record({ ...actor(req), action: 'user.mfa-reset', targetType: 'user', targetId: u.id, details: { username: u.username } });
    res.json({ ok: true });
  }));

  return r;
};
