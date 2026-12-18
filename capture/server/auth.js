'use strict';
/**
 * Sessions (JWT in an httpOnly, SameSite=Strict cookie). Permissions come from the user's
 * grants (role × org unit) — see services/access.js — loaded fresh on every request so that
 * grant changes and deactivation apply immediately.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { db } = require('./db');
const paths = require('./paths');
const access = require('./services/access');

const COOKIE = 'rc_session';

let secret = null;
function jwtSecret() {
  if (secret) return secret;
  if (process.env.CONSOLE_JWT_SECRET) { secret = process.env.CONSOLE_JWT_SECRET; return secret; }
  const file = path.join(paths.dataDir(), 'console-session.key');
  if (!fs.existsSync(file)) fs.writeFileSync(file, crypto.randomBytes(48).toString('hex'), { mode: 0o600 });
  secret = fs.readFileSync(file, 'utf8').trim();
  return secret;
}

const hashPassword = (pw) => bcrypt.hash(pw, 12);
const checkPassword = (pw, hash) => bcrypt.compare(pw, hash);

/**
 * Secure flag: config console.secureCookies (true/false) forces it; otherwise it follows the request.
 * req.secure is true for HTTPS, or for X-Forwarded-Proto: https when Express trusts the proxy (console.trustProxy).
 */
function secureCookie(res) {
  const forced = (require('./config').get('console') || {}).secureCookies;
  if (typeof forced === 'boolean') return forced;
  return !!(res.req && res.req.secure);
}

/** @returns expiry time in ms since epoch */
function issueSession(res, user, hours) {
  // ep: the user's session epoch. A session whose epoch is no longer the user's has been ended (see endSessions)
  const token = jwt.sign({ sub: user.id, ep: Number(user.session_epoch) || 0 }, jwtSecret(), { expiresIn: `${hours}h` });
  res.cookie(COOKIE, token, {
    httpOnly: true, sameSite: 'strict', secure: secureCookie(res), path: '/', maxAge: hours * 3600 * 1000,
  });
  return jwt.decode(token).exp * 1000;
}

function clearSession(res) {
  res.clearCookie(COOKIE, { path: '/', httpOnly: true, sameSite: 'strict', secure: secureCookie(res) });
}

const USER_COLS = 'id, username, display_name, email, org_unit_id, active, must_change_password, totp_enabled, session_epoch';

/**
 * Ends every session the user has (sign-out, a password change, an administrator's reset): sessions carry the
 * epoch they were issued under, and only the current one is accepted. @returns {Promise<number>} the new epoch
 */
async function endSessions(userId, client = db()) {
  const { rows: [u] } = await client.query('UPDATE users SET session_epoch = session_epoch + 1 WHERE id = $1 RETURNING session_epoch', [userId]);
  return u ? u.session_epoch : 0;
}

async function authenticate(req, res, next) {
  try {
    const token = req.cookies && req.cookies[COOKIE];
    if (!token) return res.status(401).json({ error: 'Not signed in' });
    let claims;
    try { claims = jwt.verify(token, jwtSecret()); } catch { return res.status(401).json({ error: 'Session expired' }); }
    const { rows } = await db().query(`SELECT ${USER_COLS} FROM users WHERE id = $1`, [claims.sub]);
    const user = rows[0];
    if (!user || !user.active) { clearSession(res); return res.status(401).json({ error: 'Account disabled' }); }
    if ((Number(claims.ep) || 0) !== (Number(user.session_epoch) || 0)) { clearSession(res); return res.status(401).json({ error: 'Session ended — sign in again' }); }
    req.user = user;
    req.access = await access.load(user.id);
    req.sessionExpiresAt = claims.exp * 1000;
    const allowedWhilePending = ['/api/auth/me', '/api/auth/change-password', '/api/auth/logout', '/api/auth/refresh'];
    const url = req.originalUrl.split('?')[0];
    if (user.must_change_password && !allowedWhilePending.includes(url)) {
      return res.status(403).json({ error: 'Password change required', code: 'PASSWORD_CHANGE_REQUIRED' });
    }
    // Settings → Security → two-step sign-in for everyone: a user without it can only set it up
    if (!user.totp_enabled && !allowedWhilePending.includes(url) && !['/api/auth/mfa/setup', '/api/auth/mfa/enable'].includes(url)
      && (await require('./services/settings').get('security')).requireMfa) {
      return res.status(403).json({ error: 'Set up two-step sign-in to continue', code: 'MFA_SETUP_REQUIRED' });
    }
    return next();
  } catch (err) {
    return next(err);
  }
}

/** Route guard: the user holds the permission for at least one org unit. Per-unit checks happen in the route. */
const need = (perm) => (req, res, next) => (req.access && req.access.has(perm)
  ? next()
  : res.status(403).json({ error: 'You do not have permission to do this' }));

module.exports = {
  COOKIE, USER_COLS, need, authenticate, endSessions, hashPassword, checkPassword, issueSession, clearSession,
};
