#!/usr/bin/env node
'use strict';
/**
 * Capture first (09 Nov): background work backs off while the server is busy, and catches up when it is quiet.
 *   - while calls are being set up (capture at risk), a decode waits: it starts only once they are set up
 *   - with only the CPU busy, it goes ahead after a short back-off (a server kept busy by other software
 *     must still clear its spool)
 *   - the back-off grows (0.25 s doubling), so waiting work costs nearly nothing
 *
 *   node test/resilience/contention-test.js
 */
const contention = require('../../common/contention');

let fails = 0;
const check = (ok, label, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra !== '' ? ` — ${extra}` : ''}`); if (!ok) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  contention.start();
  await sleep(1200); // first CPU sample

  // calls being set up for 4 s
  let setting = true;
  let polls = 0;
  contention.addPressure(() => { polls++; return setting ? '20 call(s) being set up' : null; });
  setTimeout(() => { setting = false; }, 4000);
  const t0 = Date.now();
  let startedAt = null;
  const work = contention.waitForRoom().then(() => { startedAt = Date.now() - t0; });
  await sleep(3500);
  check(startedAt === null, 'background work waits while calls are being set up', `still waiting after 3.5 s (${contention.busyReason()})`);
  await work;
  check(startedAt >= 4000 && startedAt < 4000 + 8000 + 3000 + 500, 'and starts once they are set up (plus at most one back-off step and the CPU grace)', `${startedAt} ms`);
  check(polls < 30, 'the back-off grows: the waiting work checked only a few times', `${polls} checks in ${(startedAt / 1000).toFixed(1)} s`);

  // capture quiet: whatever the CPU, work goes within the CPU grace
  const t1 = Date.now();
  await contention.waitForRoom();
  const w = Date.now() - t1;
  check(w <= 3000 + 8000, 'with only the CPU busy, work goes ahead after a short back-off', `${w} ms at CPU ${contention.snapshot().cpuPct}%`);

  console.log(fails ? `\n${fails} failed` : '\nall passed');
  process.exit(fails ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(2); });
