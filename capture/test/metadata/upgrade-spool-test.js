#!/usr/bin/env node
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Uploader } = require('../../recorder/lib/uploader');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'siprec-upgrade-spool-'));
const dirs = ['.upgrades', 'active-call', 'finished-call'];
const files = [
  ['.upgrades', 'release.zip', 'upgrade package'],
  ['active-call', 'stream.wav', 'active audio'],
  ['finished-call', 'session.json', '{}'],
];
try {
  for (const dir of dirs) fs.mkdirSync(path.join(root, dir));
  for (const [dir, name, content] of files) fs.writeFileSync(path.join(root, dir, name), content);
  const uploader = new Uploader({ spoolDir: root });
  assert.deepStrictEqual(uploader.usage(), {
    sessions: 2,
    bytes: Buffer.byteLength('active audio') + Buffer.byteLength('{}'),
  });
  console.log('PASS upgrade files are excluded while active and finished sessions remain counted');
} finally {
  for (const [dir, name] of files) fs.unlinkSync(path.join(root, dir, name));
  for (const dir of dirs) fs.rmdirSync(path.join(root, dir));
  fs.rmdirSync(root);
}
