#!/usr/bin/env node
'use strict';
/**
 * CSV exports (server/services/csv.js): quoting, formula-looking cells made inert, BOM and headers, and the
 * row writer waiting for a slow client.
 *   node test/archive/csv-test.js
 */
const assert = require('assert');
const { EventEmitter } = require('events');
const csv = require('../../server/services/csv');

(async () => {
  assert.strictEqual(csv.cell(null), '');
  assert.strictEqual(csv.cell(42), '42');
  assert.strictEqual(csv.cell('a,b'), '"a,b"');
  assert.strictEqual(csv.cell('say "hi"'), '"say ""hi"""');
  assert.strictEqual(csv.cell('two\nlines'), '"two\nlines"');
  assert.strictEqual(csv.cell('=HYPERLINK("x")'), '"\'=HYPERLINK(""x"")"');
  assert.strictEqual(csv.cell('+441234567890'), "'+441234567890");
  assert.strictEqual(csv.cell('@SUM(A1)'), "'@SUM(A1)");
  assert.strictEqual(csv.cell(new Date('2026-12-18T10:00:00Z')), '2026-12-18T10:00:00.000Z');
  assert.strictEqual(csv.cell({ a: 1 }), '"{""a"":1}"');
  assert.strictEqual(csv.line(['a', 1, null]), 'a,1,\r\n');
  assert.match(csv.stamp(new Date('2026-12-18T14:32:09Z')), /^2026-12-18-1432$/);

  // a response whose buffer is full on every other write
  const res = new EventEmitter();
  res.headers = {};
  res.body = '';
  res.destroyed = false;
  let n = 0;
  res.setHeader = (k, v) => { res.headers[k] = v; };
  res.write = (s) => { res.body += s; n += 1; if (n % 2 === 0) { setImmediate(() => res.emit('drain')); return false; } return true; };
  const cols = [{ label: 'Id', value: (r) => r.id }, { label: 'Name', value: (r) => r.name }];
  csv.start(res, 'out file.csv', cols);
  assert.strictEqual(res.headers['Content-Disposition'], 'attachment; filename="out_file.csv"');
  const ok = await csv.rows(res, cols, [{ id: 1, name: 'A' }, { id: 2, name: '-B' }, { id: 3, name: 'C' }]);
  assert.strictEqual(ok, true);
  assert.strictEqual(res.body, "\uFEFFId,Name\r\n1,A\r\n2,'-B\r\n3,C\r\n");

  console.log('ok - csv');
})().catch((e) => { console.error(e); process.exit(1); });
