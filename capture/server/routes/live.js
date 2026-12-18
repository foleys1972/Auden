'use strict';
/**
 * Dashboard live calls. Requires recordings.live, and each call is still limited to org units
 * where the user holds recordings.search (see services/live-calls.js).
 */
const express = require('express');
const { need } = require('../auth');
const liveCalls = require('../services/live-calls');
const { wrap } = require('../http');

module.exports = function liveRoutes() {
  const r = express.Router();

  r.get('/', need('recordings.live'), wrap(async (req, res) => {
    const calls = await liveCalls.list(req.access);
    res.json({ calls, at: new Date().toISOString() });
  }));

  return r;
};
