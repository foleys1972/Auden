#!/usr/bin/env node
'use strict';
/**
 * Transcription runs several calls when the machine is quiet, and backs off for the processor,
 * for memory, and while a recording is in progress.
 *   node test/transcriber/pace-test.js
 */
const { ceiling, slots, threadsFor } = require('../../transcriber/lib/pace');

let fails = 0;
const check = (ok, label, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra !== '' ? ` — ${extra}` : ''}`); if (!ok) fails++; };
const GB = 1024 * 1024 * 1024;

const cap = ceiling(8, 0);
check(cap === 4, 'an 8-core machine with no configured limit runs 4', String(cap));
check(ceiling(8, 1) === 1, 'an explicit limit of 1 is kept');
check(ceiling(16, 0) === 8, 'a 16-core server runs 8');
check(ceiling(64, 0) === 32, 'the automatic ceiling stops at 32');
check(ceiling(32, 48) === 32, 'a configured limit cannot pass 32');

const quiet = { cores: 8, freeBytes: 8 * GB, cpuPct: 10, recordings: 0, ceiling: 4 };
check(slots(quiet) === 4, 'quiet machine uses the full ceiling');
check(slots({ ...quiet, recordings: 2 }) === 1, 'a recording in progress leaves one call');
check(slots({ ...quiet, recordings: 2, cpuPct: 85 }) === 0, 'a recording plus a hot processor starts nothing new');
check(slots({ ...quiet, cpuPct: 92 }) === 1, 'a hot processor that is not ours starts one call only');
check(slots({ ...quiet, cpuPct: 100, running: 2 }) === 4, 'our own work does not count as a reason to slow down');
check(slots({ ...quiet, freeBytes: 1 * GB }) === 0, 'low memory starts nothing new');
check(threadsFor(8, 1, 4) === 4, 'one call keeps the configured threads');
check(threadsFor(8, 2, 4) === 3, 'two calls share the cores and leave two free', String(threadsFor(8, 2, 4)));
check(threadsFor(8, 4, 4) === 1, 'four calls use one thread each');

if (fails) { console.error(`${fails} failed`); process.exit(1); }
console.log('all passed');
