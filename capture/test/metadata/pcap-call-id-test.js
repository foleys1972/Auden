'use strict';

const assert = require('assert');
const path = require('path');
const { callIdHintFromPcapPath } = require('../../lib/recording-ingest');

assert.strictEqual(callIdHintFromPcapPath(path.join('captures', 'abc%401.2.pcap')), 'abc@1.2');
assert.strictEqual(callIdHintFromPcapPath(path.join('captures', 'plain.PCAPNG')), 'plain');
assert.strictEqual(callIdHintFromPcapPath('bad%ZZ.pcap'), 'bad%ZZ');
assert.strictEqual(callIdHintFromPcapPath('empty.pcap'), 'empty');
assert.strictEqual(callIdHintFromPcapPath('capture.wav'), null);
assert.strictEqual(callIdHintFromPcapPath(''), null);
assert.strictEqual(callIdHintFromPcapPath('unsafe%2Fid.pcap'), null);

console.log('PCAP call-ID hint tests passed');
