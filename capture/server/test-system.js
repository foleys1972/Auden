'use strict';
/**
 * Whether this console is a test system, which may keep recordings for as little as a day and may run
 * scripts/delete-old-recordings.js. Set only in the server's config file, never through the web UI or API:
 *
 *   "console": { "testSystem": "<this server's host name>" }
 *
 * The flag names the machine it applies to, so a config file copied to another server (a live one) does nothing
 * there. `true` is not accepted for the same reason. The console raises a "system.test_mode" alert while it is on,
 * and when a flag is present but ignored.
 */
const os = require('os');

const host = () => os.hostname().toLowerCase();

/** @returns {{on:boolean, configured:any, problem:string|null}} */
function status() {
  const v = require('./config').get('console.testSystem');
  if (v === undefined || v === null || v === false) return { on: false, configured: null, problem: null };
  if (typeof v === 'string' && v.trim().toLowerCase() === host()) return { on: true, configured: v, problem: null };
  return {
    on: false,
    configured: v,
    problem: v === true
      ? `"testSystem": true is no longer accepted: give this server's host name ("testSystem": "${os.hostname()}") so the flag cannot apply on another server`
      : `"testSystem" names ${JSON.stringify(v)} but this server is ${os.hostname()}: ignored (live-system retention applies)`,
  };
}

const isTestSystem = () => status().on;

module.exports = { status, isTestSystem };
