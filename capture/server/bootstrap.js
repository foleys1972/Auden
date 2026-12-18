'use strict';
/** First start: create the firm and an admin with a one-time random password. */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { db } = require('./db');
const auth = require('./auth');
const audit = require('./services/audit');
const paths = require('./paths');

module.exports = async function bootstrap(log) {
  let { rows: [root] } = await db().query('SELECT id FROM org_units WHERE parent_id IS NULL');
  if (!root) {
    ({ rows: [root] } = await db().query("INSERT INTO org_units (type, name) VALUES ('firm', 'Firm') RETURNING id"));
    await audit.record({ user: null, action: 'org.unit-created', targetType: 'org_unit', targetId: root.id, details: { name: 'Firm', type: 'firm', bootstrap: true } });
  }
  const { rows: [{ n }] } = await db().query('SELECT COUNT(*)::int AS n FROM users');
  if (n === 0) {
    const password = crypto.randomBytes(12).toString('base64url');
    const { rows: [u] } = await db().query(
      `INSERT INTO users (username, display_name, password_hash, org_unit_id, must_change_password)
       VALUES ('admin', 'Administrator', $1, $2, true) RETURNING id`, [await auth.hashPassword(password), root.id],
    );
    await db().query(
      "INSERT INTO user_grants (user_id, role_id, org_unit_id) SELECT $1, id, $2 FROM roles WHERE name = 'Administrator'",
      [u.id, root.id],
    );
    const file = path.join(paths.dataDir(), 'initial-admin-password.txt');
    fs.writeFileSync(file, `username: admin\r\npassword: ${password}\r\n(you must change it at first sign-in; delete this file afterwards)\r\n`);
    await audit.record({ user: null, action: 'user.created', targetType: 'user', targetId: 'admin', details: { bootstrap: true } });
    log.warn(`First start: created user "admin" with a one-time password, saved to ${file}`);
  }
  return root.id;
};
