'use strict';
/** Small helpers shared by the route modules. */

class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

/** Express 4 does not catch rejected promises: route them to the error handler. */
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const ipOf = (req) => (req.ip || '').replace(/^::ffff:/, '');

/** Audit context for the current request. */
const actor = (req) => ({ user: req.user, ip: ipOf(req) });

function id(v, name = 'id') {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, `${name} must be a positive integer`);
  return n;
}

function str(v, name, { required = false, max = 500 } = {}) {
  if (v === undefined || v === null || v === '') {
    if (required) throw new HttpError(400, `${name} is required`);
    return null;
  }
  if (typeof v !== 'string') throw new HttpError(400, `${name} must be text`);
  const s = v.trim();
  if (required && !s) throw new HttpError(400, `${name} is required`);
  if (s.length > max) throw new HttpError(400, `${name} must be at most ${max} characters`);
  return s || null;
}

function optInt(v, name, min = 1, max = 36500) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `${name} must be a whole number ${min}-${max}`);
  return n;
}

function errorHandler(log) {
  // eslint-disable-next-line no-unused-vars
  return (err, req, res, next) => {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message, ...(err.extra || {}) });
    if (err && err.code === '23505') return res.status(409).json({ error: 'That name or identifier is already in use' });
    if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON body' });
    log.error({ err, url: req.originalUrl }, 'request failed');
    return res.status(500).json({ error: 'Internal error — see server log' });
  };
}

module.exports = { HttpError, wrap, ipOf, actor, id, str, optInt, errorHandler };
