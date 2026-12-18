'use strict';
/**
 * Reads config/default.json then config/local.json (deep-merged).
 * Replaces the `config` npm package for the console: v1.x of that package calls
 * util.isRegExp, which Node 23+ removed.
 */
const fs = require('fs');
const path = require('path');

// default.json ships with the console; the server's own settings are config/local.json, or the file the SIPRec Node
// app writes for the console it runs (SIPREC_CONSOLE_CONFIG)
const DIR = require('./paths').app('config');
const LOCAL = process.env.SIPREC_CONSOLE_CONFIG ? path.resolve(process.env.SIPREC_CONSOLE_CONFIG) : path.join(DIR, 'local.json');

function read(name) {
  const file = path.isAbsolute(name) ? name : path.join(DIR, name);
  if (!fs.existsSync(file)) return {};
  const text = fs.readFileSync(file, 'utf8').replace(/^﻿/, ''); // tolerate a BOM
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`config/${name} is not valid JSON: ${err.message}`);
  }
}

function merge(a, b) {
  const out = { ...a };
  for (const [k, v] of Object.entries(b || {})) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && a[k] && typeof a[k] === 'object' ? merge(a[k], v) : v;
  }
  return out;
}

let cached = null;
function all() {
  if (!cached) cached = merge(read('default.json'), read(LOCAL));
  return cached;
}

/** get('postgres.connectionString') → value or undefined */
function get(key) {
  return key.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), all());
}

module.exports = { get, all };
