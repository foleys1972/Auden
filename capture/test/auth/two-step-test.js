#!/usr/bin/env node
'use strict';
/**
 * Two-step sign-in (server/services/totp.js, server/routes/auth.js) and sessions that can be ended.
 *
 *   node test/auth/two-step-test.js          the codes themselves (RFC 6238 test values): no database
 *   node test/auth/two-step-test.js --db     also the whole sign-in flow over HTTP, against the console database, with
 *                                            a test user that is removed afterwards (its audit entries stay). This
 *                                            applies migration 022 if it has not run yet. The console's own settings
 *                                            are not changed: "two-step for everyone" is switched on in this process only.
 */
process.chdir(require('path').join(__dirname, '..', '..'));
const crypto = require('crypto');
const totp = require('../../server/services/totp');

let fails = 0;
const check = (ok, label, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra !== '' ? ` — ${extra}` : ''}`); if (!ok) fails++; };

function codes() {
  const s = totp.base32(Buffer.from('12345678901234567890')); // the RFC's key
  check(totp.codeAt(s, Math.floor(59 / 30)) === '287082' && totp.codeAt(s, Math.floor(1111111109 / 30)) === '081804' && totp.codeAt(s, Math.floor(20000000000 / 30)) === '353130',
    'codes: the RFC 6238 test values come out');
  check(totp.fromBase32(totp.base32(Buffer.from('12345678901234567890'))).toString() === '12345678901234567890' && /^[A-Z2-7]{32}$/.test(totp.newSecret()), 'codes: keys are 160 bits, base32');
  const now = Date.now();
  const at = totp.stepAt(now);
  const c = totp.codeAt(s, at);
  check(totp.verify(s, c, 0, now) === at && totp.verify(s, ` ${c.slice(0, 3)} ${c.slice(3)} `, 0, now) === at, 'codes: the current code is accepted, with or without spaces');
  check(totp.verify(s, c, at, now) === null, 'codes: a code is not accepted twice');
  check(totp.verify(s, totp.codeAt(s, at - 1), 0, now) === at - 1 && totp.verify(s, totp.codeAt(s, at + 1), 0, now) === at + 1, 'codes: the one before and the one after are accepted (clocks differ)');
  check(totp.verify(s, totp.codeAt(s, at - 3), 0, now) === null && totp.verify(s, 'abcdef', 0, now) === null && totp.verify(s, '', 0, now) === null, 'codes: an old code, letters or nothing are refused');
  const r = totp.newRecoveryCodes();
  const left = totp.useRecovery(r.hashes, r.codes[2].toUpperCase().replace('-', ' '));
  check(r.codes.length === 8 && new Set(r.codes).size === 8 && left && left.length === 7 && totp.useRecovery(left, r.codes[2]) === null && totp.useRecovery(r.hashes, 'abcde-abcde') === null,
    'recovery: each code works once, however it is typed; an unknown one is refused');
  check(!JSON.stringify(r.hashes).includes(r.codes[0].replace('-', '')), 'recovery: only hashes are kept');
}

async function flow() {
  const quiet = { info() {}, warn() {}, error() {}, debug() {} };
  const express = require('express');
  const cookieParser = require('cookie-parser');
  const dbm = require('../../server/db');
  const auth = require('../../server/auth');
  const settings = require('../../server/services/settings');
  const { errorHandler } = require('../../server/http');
  await dbm.open(quiet);
  const db = dbm.db();
  const realGet = settings.get;
  let requireMfa = false;
  settings.get = async (s) => (s === 'security' ? { ...(await realGet(s)), requireMfa } : realGet(s));

  const app = express();
  app.use(cookieParser());
  app.use(express.json());
  app.use('/api/auth', require('../../server/routes/auth')());
  app.get('/api/ping', auth.authenticate, (req, res) => res.json({ ok: true }));
  app.use(errorHandler(quiet));
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  /** A browser: keeps the session cookie between calls. */
  const browser = () => {
    let cookie = '';
    return async (method, url, body) => {
      const res = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
      const set = res.headers.get('set-cookie');
      if (set) cookie = set.split(';')[0];
      return { status: res.status, body: await res.json().catch(() => ({})) };
    };
  };

  const name = `two-step-test-${crypto.randomBytes(3).toString('hex')}`;
  const password = crypto.randomBytes(12).toString('base64url');
  const { rows: [root] } = await db.query('SELECT id FROM org_units WHERE parent_id IS NULL ORDER BY id LIMIT 1');
  const { rows: [user] } = await db.query(
    'INSERT INTO users (username, display_name, password_hash, org_unit_id, must_change_password) VALUES ($1,$2,$3,$4,false) RETURNING id',
    [name, 'Two-step test', await auth.hashPassword(password), root.id],
  );
  try {
    const a = browser();
    let r = await a('POST', '/api/auth/login', { username: name, password });
    check(r.status === 200 && r.body.user.mfaEnabled === false && r.body.user.mfaRequired === false, 'sign-in: password only while two-step is off', `${r.status}`);
    check((await a('GET', '/api/ping')).status === 200, 'session: signed in');

    check((await a('POST', '/api/auth/mfa/setup', { password: 'wrong' })).status === 400, 'set-up: needs the password again');
    r = await a('POST', '/api/auth/mfa/setup', { password });
    const secret = r.body.secret;
    check(r.status === 200 && /^[A-Z2-7]{32}$/.test(secret) && r.body.uri.startsWith('otpauth://totp/') && r.body.uri.includes(secret), 'set-up: gives a key and a link for the app');
    const stored = (await db.query('SELECT totp_secret, totp_enabled FROM users WHERE id = $1', [user.id])).rows[0];
    check(!stored.totp_enabled && stored.totp_secret && !stored.totp_secret.includes(secret), 'set-up: the key is stored encrypted, and nothing is on until a code is confirmed');
    check((await browser()('POST', '/api/auth/login', { username: name, password })).status === 200, 'set-up: until then, signing in still needs only the password');
    check((await a('POST', '/api/auth/mfa/enable', { code: '000000' === totp.codeAt(secret, totp.stepAt()) ? '111111' : '000000' })).status === 400, 'set-up: a wrong code does not turn it on');
    r = await a('POST', '/api/auth/mfa/enable', { code: totp.codeAt(secret, totp.stepAt()) });
    const recovery = r.body.recoveryCodes || [];
    check(r.status === 200 && recovery.length === 8, 'set-up: the right code turns it on and gives eight recovery codes');

    const b = browser();
    r = await b('POST', '/api/auth/login', { username: name, password });
    check(r.status === 401 && r.body.code === 'MFA_REQUIRED', 'sign-in: the password alone now asks for a code', `${r.status} ${r.body.code}`);
    const failsBefore = (await db.query('SELECT failed_logins FROM users WHERE id = $1', [user.id])).rows[0].failed_logins;
    check(failsBefore === 0, 'sign-in: being asked for the code is not counted as a failed sign-in');
    r = await b('POST', '/api/auth/login', { username: name, password, code: '12345' });
    check(r.status === 401 && (await db.query('SELECT failed_logins FROM users WHERE id = $1', [user.id])).rows[0].failed_logins === 1, 'sign-in: a wrong code is refused and counts towards the lockout');
    // the code used to turn it on belongs to this 30-second step, so the next step's code is used here
    const next = totp.codeAt(secret, totp.stepAt() + 1);
    r = await b('POST', '/api/auth/login', { username: name, password, code: next });
    check(r.status === 200 && r.body.user.mfaEnabled === true, 'sign-in: password and code sign in', `${r.status} ${r.body.error || ''}`);
    check((await browser()('POST', '/api/auth/login', { username: name, password, code: next })).status === 401, 'sign-in: the same code does not work a second time');
    check((await browser()('POST', '/api/auth/login', { username: name, password: 'wrong', code: totp.codeAt(secret, totp.stepAt() + 1) })).status === 401, 'sign-in: a right code does not make up for a wrong password');
    await db.query('UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = $1', [user.id]);

    const c = browser();
    r = await c('POST', '/api/auth/login', { username: name, password, code: recovery[0] });
    check(r.status === 200, 'recovery: a recovery code signs in', `${r.status} ${r.body.error || ''}`);
    check((await browser()('POST', '/api/auth/login', { username: name, password, code: recovery[0] })).status === 401, 'recovery: but only once');
    await db.query('UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = $1', [user.id]);

    // sessions: a, b and c are all signed in; signing out of one ends them all
    check((await b('GET', '/api/ping')).status === 200 && (await c('GET', '/api/ping')).status === 200, 'session: several browsers signed in');
    check((await b('POST', '/api/auth/logout')).status === 200 && (await c('GET', '/api/ping')).status === 401 && (await a('GET', '/api/ping')).status === 401,
      'session: signing out ends every session of the user (a copied cookie stops working)');

    // an administrator resets a lost phone (what POST /api/users/:id/reset-mfa does)
    await db.query("UPDATE users SET totp_enabled = false, totp_secret = NULL, totp_last_step = 0, totp_recovery = '[]'::jsonb WHERE id = $1", [user.id]);
    await auth.endSessions(user.id);
    const d = browser();
    check((await d('POST', '/api/auth/login', { username: name, password })).status === 200, 'reset: after a reset the password alone signs in again');
    requireMfa = true; // Settings → Security → require two-step sign-in for every user
    r = await d('GET', '/api/ping');
    check(r.status === 403 && r.body.code === 'MFA_SETUP_REQUIRED', 'required: a user without it can do nothing else', `${r.status} ${r.body.code}`);
    r = await d('GET', '/api/auth/me');
    check(r.status === 200 && r.body.user.mfaRequired === true, 'required: the session says so, so the set-up page is shown');
    r = await d('POST', '/api/auth/mfa/setup', { password });
    const r2 = await d('POST', '/api/auth/mfa/enable', { code: totp.codeAt(r.body.secret, totp.stepAt()) });
    check(r.status === 200 && r2.status === 200 && (await d('GET', '/api/ping')).status === 200, 'required: setting it up lets them in');
    check((await d('POST', '/api/auth/mfa/disable', { password, code: totp.codeAt(r.body.secret, totp.stepAt() + 1) })).status === 403, 'required: and it cannot then be turned off');
    requireMfa = false;
    check((await d('POST', '/api/auth/mfa/disable', { password, code: totp.codeAt(r.body.secret, totp.stepAt() + 1) })).status === 200, 'turn off: with the password and a code, when the firm does not require it');

    // a password change keeps this browser signed in and ends the others
    const e = browser();
    await e('POST', '/api/auth/login', { username: name, password });
    const newPassword = crypto.randomBytes(12).toString('base64url');
    r = await d('POST', '/api/auth/change-password', { current: password, next: newPassword });
    check(r.status === 200 && (await d('GET', '/api/ping')).status === 200 && (await e('GET', '/api/ping')).status === 401, 'session: a password change ends the user\'s other sessions, not this one', `${r.status} ${r.body.error || ''}`);
  } finally {
    await db.query('DELETE FROM users WHERE id = $1', [user.id]).catch((err) => console.log(`could not remove the test user ${name}: ${err.message}`));
    settings.get = realGet;
    server.close();
    await dbm.close();
  }
}

(async () => {
  codes();
  if (process.argv.includes('--db')) await flow();
  console.log(fails ? `\n${fails} FAILED` : '\nall passed');
  process.exit(fails ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(1); });
