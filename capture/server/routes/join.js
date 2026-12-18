'use strict';
/**
 * Public: a new server asks to join this console from the SIPRec Node app. No user session and no token yet —
 * the request only waits for an admin. The app polls with the secret it was given and collects its token once an
 * admin has approved it (Integrations → Recorders → Join requests).
 */
const express = require('express');
const joins = require('../services/node-join');
const { wrap, ipOf, id } = require('../http');
const VERSION = require('../../package.json').version;

module.exports = function joinRoutes() {
  const r = express.Router();

  // lets the app check that an address is a SIPRec console before it asks to join
  r.get('/hello', (req, res) => res.json({ siprecConsole: true, version: VERSION }));

  r.post('/', wrap(async (req, res) => {
    res.status(201).json(await joins.request(req.body || {}, ipOf(req)));
  }));

  r.get('/:id', wrap(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await joins.poll(id(req.params.id), req.get('X-Join-Secret'), ipOf(req)));
  }));

  r.delete('/:id', wrap(async (req, res) => {
    await joins.cancel(id(req.params.id), req.get('X-Join-Secret'));
    res.json({ ok: true });
  }));

  return r;
};
