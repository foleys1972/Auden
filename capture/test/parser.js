const test = require('tape').test ;
const parsePayload = require('./../lib/payload-parser') ;
const combinePayloads = require('./../lib/payload-combiner') ;
const fs = require('fs-extra') ;

function combineAndVerifyPayloads(filename, delimiter, t) {
  fs.readFile(`${__dirname}/data/${filename}`, 'utf8')
    .then((data) => {
      const sdp = data.split('__split_here__');
      t.ok(sdp.length === 2, 'read two sdps');
      const full = combinePayloads(sdp[0], sdp[1], sdp[0], sdp[1]);
      t.pass('combined payloads');
      t.end();
    })
    .catch((err) => {
      console.error(err.stack);
      t.error(err);
    });
}

const quietLogger = {info() {}, warn() {}, error() {}, debug() {}};

function loadPayload(filename, delimiter) {
  return fs.readFile(`${__dirname}/data/${filename}`, 'utf8')
    .then((data) => {
      const segments = data.split(`\n${delimiter}`) ;
      // sample files have CRLF line endings; '.' does not match '\r'
      const regex = /Content-Type:\s+(.*?)\r?\n(?:.*\r?\n)*?\r?\n([\s\S]*)$/;
      const req = {payload: []} ;

      for (let i = 1; i < segments.length; i++) {
        const arr = regex.exec(segments[i]) ;
        if (!arr) {
          continue;
        }
        req.payload.push({type: arr[1].trim(), content: arr[2]}) ;
      }
      return parsePayload({req, logger: quietLogger}) ;
    });
}

function parseAndVerifyPayload(filename, delimiter, t, extra) {
  loadPayload(filename, delimiter)
    .then((obj) => {
      t.ok(obj.sdp1, 'parsed first SDP');
      t.ok(obj.sdp2, 'parsed second SDP');
      t.ok(obj.caller.aor, 'parsed caller aor');
      t.ok(obj.sessionId, `parsed session id ${obj.sessionId}`);
      t.ok(obj.recordingSessionId, `parsed recording session id: ${obj.recordingSessionId}`);
      if (extra) extra(obj);
      t.end();
      return;
    })
    .catch((err) => {
      console.error(err.stack);
      t.error(err);
    });
}
test('parser: Broadworks SIPREC payload', (t) => {
  parseAndVerifyPayload('broadworks-offer-2.txt', '--foobar', t) ;
}) ;
test('parser: Promcomm SIPREC payload', (t) => {
  parseAndVerifyPayload('procomm-siprec-offer.txt', '--2CD2A2E9', t) ;
}) ;
test('parser: Sonus SIPREC payload', (t) => {
  parseAndVerifyPayload('sonus-siprec-offer.txt', '--sonus-content-delim', t, (obj) => {
    // <callData> From/To decide direction — label 1 is sent by the CALLED party in Sonus metadata
    t.equal(obj.caller.aor, 'sip:2249888500@172.16.198.55', 'caller from callData fromhdr');
    t.equal(obj.caller.name, 'Extension 8500', 'caller display name from callData');
    t.equal(obj.callee.aor, 'sip:2249888012@172.16.195.72', 'callee from callData tohdr');
    t.notOk('name' in obj.callee, 'no empty callee name');
    t.equal(obj.originalCallId, '2da553f7-a48b-1235-d6a2-5254003a4988', 'original Call-ID from callData');
    t.deepEqual(obj.streams.map((s) => [s.label, s.aor]),
      [['1', 'sip:2249888012@172.16.195.72'], ['2', 'sip:2249888500@172.16.198.55']],
      'each stream label mapped to the participant that sends it');
  });
}) ;
test('parser: Broadworks labels 10/20 keep caller and map streams', (t) => {
  parseAndVerifyPayload('broadworks-offer-2.txt', '--foobar', t, (obj) => {
    t.equal(obj.caller.aor, 'sip:9878942259@212.188.68.145', 'caller is first participant');
    t.equal(obj.callee.aor, 'sip:ASBCE@asbce.com', 'callee is second participant');
    t.deepEqual(obj.streams.map((s) => [s.label, s.aor]),
      [['10', 'sip:9878942259@212.188.68.145'], ['20', 'sip:ASBCE@asbce.com']], 'streams mapped by label');
  });
}) ;
test('parser: Cisco SIPREC payload', (t) => {
  parseAndVerifyPayload('cisco-siprec-offer.txt', '--uniqueBoundary', t) ;
}) ;
test('parser: Connectel SIPREC payload', (t) => {
  parseAndVerifyPayload('connectel-offer.txt', '--OSS-unique-boundary-42', t) ;
}) ;
test('parser: Connectel SIPREC payload (2)', (t) => {
  parseAndVerifyPayload('connectel-offer2.txt', '--OSS-unique-boundary-42', t) ;
}) ;
test('parser: Connectel SIPREC payload (3)', (t) => {
  parseAndVerifyPayload('connectel-offer3.txt', '--OSS-unique-boundary-42', t) ;
}) ;
test('parser: inactive sdp', (t) => {
  parseAndVerifyPayload('inactive-sdp-offer.txt', '--uniqueBoundary', t) ;
}) ;
test('combiner: sample1)', (t) => {
  combineAndVerifyPayloads('sample-sdps.txt', '__split_here__', t) ;
}) ;
test('combiner: sample2)', (t) => {
  combineAndVerifyPayloads('sample-sdp2.txt', '__split_here__', t) ;
}) ;
test('combiner: sample3)', (t) => {
  combineAndVerifyPayloads('sample-sdp3.txt', '__split_here__', t) ;
}) ;
