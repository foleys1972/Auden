'use strict';
const express = require('express');
const { db } = require('../db');
const auth = require('../auth');
const audit = require('../services/audit');
const settings = require('../services/settings');
const org = require('../services/org');
const access = require('../services/access');
const totp = require('../services/totp');
const secrets = require('../services/secrets');
const { wrap, HttpError, ipOf, actor, str } = require('../http');

async function sessionPayload(user, expiresAt, acc) {
  const a = acc || await access.load(user.id);
  const [general, security, path] = await Promise.all([settings.get('general'), settings.get('security'), org.ancestors(user.org_unit_id)]);
  const viewerSite = path.find((unit) => unit.type === 'site');
  return {
    expiresAt,
    user: {
      id: user.id, username: user.username, displayName: user.display_name, email: user.email,
      orgUnitId: user.org_unit_id, orgPath: path.map((x) => x.name).reverse(), mustChangePassword: user.must_change_password,
      // two-step sign-in: whether this user has it, and whether they must set it up before doing anything else
      mfaEnabled: !!user.totp_enabled, mfaRequired: !!security.requireMfa && !user.totp_enabled,
    },
    grants: a.grants.map((g) => ({ role: g.role_name, orgUnit: g.org_unit_name })),
    permissions: a.held(),
    site: { name: general.siteName, timezone: general.timezone, oversightUrl: general.oversightUrl || null },
    viewerTimeZone: {
      zone: (viewerSite && viewerSite.time_zone) || general.timezone || 'UTC',
      source: viewerSite && viewerSite.time_zone ? 'site' : 'console-default',
      siteName: viewerSite ? viewerSite.name : null,
    },
  };
}

/** The user's authenticator key (stored encrypted), or null. */
const secretOf = (u) => { try { return secrets.open(u.totp_secret).s || null; } catch { return null; } };

module.exports = function authRoutes() {
  const r = express.Router();

  r.post('/login', wrap(async (req, res) => {
    const username = str(req.body.username, 'username', { required: true, max: 100 });
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    const code = typeof req.body.code === 'string' ? req.body.code.trim().slice(0, 40) : '';
    const sec = await settings.get('security');
    const { rows: [u] } = await db().query(
      `SELECT ${auth.USER_COLS}, password_hash, failed_logins, locked_until, totp_secret, totp_last_step, totp_recovery FROM users WHERE lower(username) = lower($1)`, [username],
    );
    const fail = async (reason) => {
      await audit.record({ user: null, ip: ipOf(req), action: 'auth.login-failed', targetType: 'user', targetId: username, details: { reason } });
      throw new HttpError(401, reason === 'locked' ? 'Account temporarily locked after repeated failures — try again later'
        : /code/.test(reason) ? 'That code is not valid' : 'Invalid username or password', /code/.test(reason) ? { code: 'MFA_REQUIRED' } : undefined);
    };
    // a wrong password and a wrong code count the same towards the lockout
    const wrong = async (what) => {
      const n = u.failed_logins + 1;
      const lock = n >= sec.maxFailedLogins;
      await db().query(
        `UPDATE users SET failed_logins = $2, locked_until = CASE WHEN $3 THEN now() + ($4 || ' minutes')::interval ELSE locked_until END WHERE id = $1`,
        [u.id, lock ? 0 : n, lock, String(sec.lockoutMinutes)],
      );
      return fail(lock ? `${what} — account locked` : what);
    };
    if (!u || !u.active) return fail(u ? 'disabled' : 'unknown user');
    if (u.locked_until && new Date(u.locked_until) > new Date()) return fail('locked');
    if (!(await auth.checkPassword(password, u.password_hash))) return wrong('wrong password');
    let usedRecovery = false;
    if (u.totp_enabled) {
      // the password was right: ask for the code (not a failure, nothing is counted)
      if (!code) throw new HttpError(401, 'Enter the code from your authenticator app', { code: 'MFA_REQUIRED' });
      const secret = secretOf(u);
      const step = secret ? totp.verify(secret, code, Number(u.totp_last_step) || 0) : null;
      if (step !== null) {
        await db().query('UPDATE users SET totp_last_step = $2 WHERE id = $1', [u.id, step]);
      } else {
        const left = totp.useRecovery(u.totp_recovery, code);
        if (!left) return wrong('wrong code');
        await db().query('UPDATE users SET totp_recovery = $2 WHERE id = $1', [u.id, JSON.stringify(left)]);
        usedRecovery = true;
      }
    }
    await db().query('UPDATE users SET failed_logins = 0, locked_until = NULL, last_login_at = now() WHERE id = $1', [u.id]);
    const { sessionHours } = await settings.get('general');
    const expiresAt = auth.issueSession(res, u, sessionHours);
    await audit.record({ user: u, ip: ipOf(req), action: 'auth.login', targetType: 'user', targetId: u.id,
      details: { twoStep: !!u.totp_enabled, ...(usedRecovery ? { recoveryCode: true } : {}) } });
    res.json(await sessionPayload(u, expiresAt));
  }));

  r.post('/refresh', auth.authenticate, wrap(async (req, res) => {
    const { sessionHours } = await settings.get('general');
    const expiresAt = auth.issueSession(res, req.user, sessionHours);
    await audit.record({ ...actor(req), action: 'auth.session-extended', targetType: 'user', targetId: req.user.id });
    res.json(await sessionPayload(req.user, expiresAt, req.access));
  }));

  r.post('/logout', auth.authenticate, wrap(async (req, res) => {
    // ends every session of this user, not only this browser's: a copied session cookie stops working too
    await auth.endSessions(req.user.id);
    auth.clearSession(res);
    await audit.record({ ...actor(req), action: 'auth.logout', targetType: 'user', targetId: req.user.id });
    res.json({ ok: true });
  }));

  r.get('/me', auth.authenticate, wrap(async (req, res) => res.json(await sessionPayload(req.user, req.sessionExpiresAt, req.access))));

  r.post('/change-password', auth.authenticate, wrap(async (req, res) => {
    const { current, next } = req.body || {};
    const { minPasswordLength } = await settings.get('security');
    if (typeof next !== 'string' || next.length < minPasswordLength) throw new HttpError(400, `New password must be at least ${minPasswordLength} characters`);
    if (next === current) throw new HttpError(400, 'New password must differ from the current one');
    const { rows: [u] } = await db().query('SELECT password_hash FROM users WHERE id = $1', [req.user.id]);
    if (!(await auth.checkPassword(String(current || ''), u.password_hash))) throw new HttpError(400, 'Current password is wrong');
    await db().query('UPDATE users SET password_hash = $2, must_change_password = false, updated_at = now() WHERE id = $1', [req.user.id, await auth.hashPassword(next)]);
    // every other session of this user ends; this one carries on
    const epoch = await auth.endSessions(req.user.id);
    const { sessionHours } = await settings.get('general');
    auth.issueSession(res, { ...req.user, session_epoch: epoch }, sessionHours);
    await audit.record({ ...actor(req), action: 'auth.password-changed', targetType: 'user', targetId: req.user.id });
    res.json({ ok: true });
  }));

  // ------------------------------------------------------------ two-step sign-in
  const mine = async (req) => (await db().query('SELECT password_hash, totp_secret, totp_enabled, totp_last_step FROM users WHERE id = $1', [req.user.id])).rows[0];
  const needPassword = async (req, u) => {
    if (!(await auth.checkPassword(String((req.body && req.body.password) || ''), u.password_hash))) throw new HttpError(400, 'Password is wrong');
  };

  /** Step 1: a new key for the authenticator app. Nothing changes at sign-in until a code from it is confirmed. */
  r.post('/mfa/setup', auth.authenticate, wrap(async (req, res) => {
    const u = await mine(req);
    await needPassword(req, u);
    if (u.totp_enabled) throw new HttpError(409, 'Two-step sign-in is already on. Turn it off first to set up a new device.');
    const secret = totp.newSecret();
    await db().query('UPDATE users SET totp_secret = $2 WHERE id = $1', [req.user.id, secrets.seal({ s: secret })]);
    const { siteName } = await settings.get('general');
    await audit.record({ ...actor(req), action: 'auth.mfa-setup-started', targetType: 'user', targetId: req.user.id });
    res.json({ secret, uri: totp.uri(siteName || 'Auden Capture', req.user.username, secret) });
  }));

  /** Step 2: a code from the app turns it on. Returns the recovery codes, once. */
  r.post('/mfa/enable', auth.authenticate, wrap(async (req, res) => {
    const u = await mine(req);
    if (u.totp_enabled) throw new HttpError(409, 'Two-step sign-in is already on');
    const secret = secretOf(u);
    if (!secret) throw new HttpError(400, 'Start the set-up again');
    const step = totp.verify(secret, req.body && req.body.code, 0);
    if (step === null) throw new HttpError(400, 'That code is not valid. Check the time on your phone and try the next code.');
    const rec = totp.newRecoveryCodes();
    await db().query('UPDATE users SET totp_enabled = true, totp_last_step = $2, totp_recovery = $3 WHERE id = $1', [req.user.id, step, JSON.stringify(rec.hashes)]);
    await audit.record({ ...actor(req), action: 'auth.mfa-enabled', targetType: 'user', targetId: req.user.id });
    res.json({ ok: true, recoveryCodes: rec.codes });
  }));

  r.post('/mfa/disable', auth.authenticate, wrap(async (req, res) => {
    const u = await mine(req);
    if (!u.totp_enabled) throw new HttpError(409, 'Two-step sign-in is not on');
    if ((await settings.get('security')).requireMfa) throw new HttpError(403, 'Two-step sign-in is required for every user. An administrator can reset it if you have a new phone.');
    await needPassword(req, u);
    const step = totp.verify(secretOf(u) || '', req.body && req.body.code, Number(u.totp_last_step) || 0);
    if (step === null) throw new HttpError(400, 'That code is not valid');
    await db().query("UPDATE users SET totp_enabled = false, totp_secret = NULL, totp_last_step = 0, totp_recovery = '[]'::jsonb WHERE id = $1", [req.user.id]);
    await audit.record({ ...actor(req), action: 'auth.mfa-disabled', targetType: 'user', targetId: req.user.id });
    res.json({ ok: true });
  }));

  return r;
};

module.exports.sessionPayload = sessionPayload;
