#!/usr/bin/env node
'use strict';
/**
 * Post-processing before archiving: speech detection, combining TX and RX into one WAV, and the queue that
 * archives a logger's call (stereo, mono and separate), including the fallback when processing keeps failing.
 * Runs against the console database and archive. The archive format is overridden in this process only
 * (the console's settings are not changed). Test recordings are removed at the end; their "archived" audit
 * entries stay, because the audit log cannot be edited.
 *
 * Run it while no calls are being archived: a running console's own processing worker could pick up a test
 * job first and archive it with the real settings (the test then fails, nothing is harmed).
 *
 *   node test/processing/processing-test.js
 */
process.chdir(require('path').join(__dirname, '..', '..'));
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const dbm = require('../../server/db');
const wav = require('../../server/services/wav');
const speech = require('../../server/services/speech');
const { combine } = require('../../server/services/combine');
const settings = require('../../server/services/settings');
const processing = require('../../server/services/processing');
const store = require('../../server/services/archive-store');
const recordings = require('../../server/services/recordings');

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
let fails = 0;
const check = (ok, label, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra !== '' ? ` — ${extra}` : ''}`); if (!ok) fails++; };
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'siprec-processing-'));
const RATE = 8000;

/* ------------------------------------------------------------------ synthetic audio */

let seed = 7;
const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
/** Writes a mono 16-bit WAV from a sample function f(t seconds) → -1..1. */
function writeWav(name, seconds, f, rate = RATE) {
  const n = Math.round(seconds * rate);
  const data = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) data.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(f(i / rate) * 32767))), i * 2);
  const file = path.join(TMP, name);
  fs.writeFileSync(file, Buffer.concat([wav.header(data.length, rate, 1), data]));
  return file;
}
/** Speech-like: noise shaped by a syllable envelope (about 4 per second), with pauses between phrases. */
const speechLike = (level) => (t) => {
  const phrase = (t % 4) < 2.6;                      // 2.6 s of talk, 1.4 s pause
  const syll = Math.max(0, Math.sin(2 * Math.PI * 4 * t)) ** 2 * (0.6 + 0.4 * Math.sin(2 * Math.PI * 0.7 * t) ** 2);
  return phrase ? level * syll * (rnd() * 2 - 1) : 0.0005 * (rnd() * 2 - 1);
};
const tone = (level, hz) => (t) => level * Math.sin(2 * Math.PI * hz * t);
const toneBursts = (level) => (t) => ((t % 6) < 3 ? level * Math.sin(2 * Math.PI * 440 * t) : 0.0005 * (rnd() * 2 - 1));
const hiss = (level) => () => level * (rnd() * 2 - 1);

(async () => {
  // 1. speech detection
  const sp = speech.analyse(writeWav('speech.wav', 20, speechLike(0.5)));
  check(sp.speechMs > 8000 && sp.toneMs < 1000, 'speech: speech-like audio is detected as speech', `${(sp.speechMs / 1000).toFixed(1)} s of 20 s, level ${sp.speechLevelDb} dBFS`);
  const tn = speech.analyse(writeWav('tone.wav', 20, tone(0.3, 1000)));
  check(tn.speechMs < 1000 && tn.toneMs > 18000, 'speech: a steady 1 kHz tone is not speech', `${(tn.toneMs / 1000).toFixed(1)} s of tone`);
  const tb = speech.analyse(writeWav('tonebursts.wav', 30, toneBursts(0.3)));
  check(tb.speechMs < 1000 && tb.toneMs > 10000, 'speech: tone bursts like the call simulator\'s are not speech', `${(tb.speechMs / 1000).toFixed(1)} s speech, ${(tb.toneMs / 1000).toFixed(1)} s tone`);
  const si = speech.analyse(writeWav('hiss.wav', 20, hiss(0.0003)));
  check(si.speechMs < 500, 'speech: background hiss is not speech', `${si.speechMs} ms`);
  const zero = speech.analyse(writeWav('zero.wav', 10, () => 0));
  check(zero.speechMs === 0 && zero.noiseFloorDb === null, 'speech: digital silence (gap padding) is ignored');
  const loud = speech.analyse(writeWav('clipped.wav', 20, (t) => Math.max(-1, Math.min(1, speechLike(3)(t)))));
  const quietSp = speech.analyse(writeWav('quiet.wav', 20, speechLike(0.012)));
  const a1 = speech.assessCall([{ label: '1', role: 'local', result: loud }, { label: '2', role: 'remote', result: quietSp }], { speechMinSec: 1 });
  check(a1.flag === 'speech' && a1.streams[0].levelWarning === 'clipping' && a1.streams[1].levelWarning === 'very quiet', 'speech: flags a distorted side and a very quiet side', `${loud.clippingPct}% clipped, ${quietSp.speechLevelDb} dBFS`);
  check(speech.assessCall([{ label: '1', role: 'local', result: sp }, { label: '2', role: 'remote', result: si }], { speechMinSec: 1 }).flag === 'one_way', 'speech: speech on one side only is one-way');
  check(speech.assessCall([{ label: '1', role: 'local', result: tn }, { label: '2', role: 'remote', result: si }], { speechMinSec: 1 }).flag === 'no_speech', 'speech: tone and silence is no speech');

  // 2. combining
  const L = writeWav('L.wav', 2, (t) => ((Math.floor(t * RATE) % 100) - 50) / 100);
  const R = writeWav('R.wav', 1.5, (t) => -((Math.floor(t * RATE) % 64) - 32) / 64);
  const st = combine([{ path: R, role: 'remote', label: '2' }, { path: L, role: 'local', label: '1' }], 'stereo', path.join(TMP, 'st.wav'));
  const sb = fs.readFileSync(st.path);
  const si2 = wav.info(st.path);
  const l = (f, i) => fs.readFileSync(f).readInt16LE(44 + i * 2);
  const ok = [0, 1, 777, 11999].every((i) => sb.readInt16LE(44 + i * 4) === l(L, i) && sb.readInt16LE(44 + i * 4 + 2) === l(R, i))
    && sb.readInt16LE(44 + 13000 * 4 + 2) === 0 && sb.readInt16LE(44 + 13000 * 4) === l(L, 13000);
  check(si2.channels === 2 && si2.durationMs === 2000 && ok && st.left[0] === '1', 'combine: stereo puts TX on the left and RX on the right, sample for sample; the shorter side is padded');
  const mo = combine([{ path: L, role: 'local', label: '1' }, { path: R, role: 'remote', label: '2' }], 'mono', path.join(TMP, 'mo.wav'));
  const mb = fs.readFileSync(mo.path);
  const sum = (i) => Math.max(-32768, Math.min(32767, l(L, i) + l(R, i)));
  check(wav.info(mo.path).channels === 1 && [5, 999, 11000].every((i) => mb.readInt16LE(44 + i * 2) === sum(i)), 'combine: mono mixes the sides');
  let bad = null;
  try { combine([{ path: L, role: 'local', label: '1' }, { path: writeWav('16k.wav', 1, tone(0.1, 300), 16000), role: 'remote', label: '2' }], 'stereo', path.join(TMP, 'x.wav')); } catch (e) { bad = e.message; }
  check(/sample rates/.test(bad || ''), 'combine: refuses streams with different sample rates', bad);

  // 3. the queue, end to end against the database and archive
  await dbm.open(quiet);
  const db = dbm.db();
  const { rows: [logger] } = await db.query("SELECT * FROM recorders WHERE role = 'logger' AND enabled ORDER BY id LIMIT 1");
  const realGet = settings.get;
  let override = {};
  settings.get = async (s) => (s === 'processing' ? { ...(await realGet(s)), ...override } : realGet(s));
  const made = [];
  const jobIds = []; // the test runs only its own jobs: the lab database is shared with a live console
  async function job(key, format, files, extra = {}) {
    override = { archiveFormat: format, speechEngine: 'energy', ...extra }; // synthetic "speech" below is noise to Silero
    const up = path.join(TMP, `upload-${key}`);
    fs.mkdirSync(up);
    const streams = files.map(([label, role, src]) => {
      fs.copyFileSync(src, path.join(up, `stream-${label}.wav`));
      const data = fs.readFileSync(src);
      return { file: `stream-${label}.wav`, label, role, aor: `sip:${label}@test`, name: role === 'local' ? 'Test Trader' : 'Counterparty', sha256: crypto.createHash('sha256').update(data).digest('hex'), bytes: data.length };
    });
    const durationMs = Math.max(...files.map(([, , src]) => wav.info(src).durationMs));
    const payload = {
      args: {
        startTime: new Date(Date.now() - durationMs).toISOString(), endTime: new Date().toISOString(), sipCallId: `proc-test-${key}@test`, callRef: null,
        defaultOrgUnitId: logger.org_unit_id, integrationId: logger.integration_id, identities: [], direction: 'internal',
        localParty: 'Test Trader', remoteParty: 'Counterparty', recorderId: logger.id, siprec: null, metadataStatus: 'siprec_only', channel: 'siprec',
      },
      quality: { endReason: 'bye', heldMs: 0, streams: streams.map((s) => ({ label: s.label, durationMs, stats: { received: Math.floor(durationMs / 20), lost: 0, foreign: 0, joinMs: 0, firstPacketMs: 20 } })) },
      streams,
      // the encoded audio as the logger received it (G.722 / G.729 / Opus calls)
      ...(extra.originals ? { originals: extra.originals.map(([file, label, data]) => {
        fs.writeFileSync(path.join(up, file), data);
        return { file, label, sha256: crypto.createHash('sha256').update(data).digest('hex'), bytes: data.length };
      }) } : {}),
    };
    delete override.originals;
    const q = await processing.enqueue(logger, `proc-test-${key}`, up, payload, { parked: true });
    jobIds.push(q.id);
    if (extra.attemptsBefore) await db.query('UPDATE ingest_queue SET attempts = $2 WHERE id = $1', [q.id, extra.attemptsBefore]);
    return { q, streams };
  }
  const run = async () => { for (let i = 0; i < 10; i++) if (!(await processing.runOnce(quiet, { backoff: false, ids: jobIds }))) break; };
  const rec = async (q) => {
    const { rows: [r] } = await db.query('SELECT q.state, q.last_error, q.dir, r.* FROM ingest_queue q LEFT JOIN recordings r ON r.id = q.recording_id WHERE q.id = $1', [q.id]);
    if (r && r.id) made.push(r);
    return r;
  };
  const tag = crypto.randomBytes(3).toString('hex');
  const speechWav = writeWav('callL.wav', 12, speechLike(0.4));
  const silentWav = writeWav('callR.wav', 12, hiss(0.0003));

  const a = await job(`${tag}-stereo`, 'stereo', [['1', 'local', speechWav], ['2', 'remote', silentWav]]);
  check(JSON.stringify(processing.receivedFiles(a.q.payload)) === JSON.stringify(a.streams.map((s) => ({ label: s.label, file: s.file, sha256: s.sha256, size_bytes: s.bytes }))), 'queue: the logger is told it delivered exactly its own streams and hashes (so it frees its spool)');
  await run(); // the archive format is read when the call is processed, so each job runs before the next is queued
  const b = await job(`${tag}-mono`, 'mono', [['1', 'local', speechWav], ['2', 'remote', speechWav]]);
  await run();
  const c = await job(`${tag}-separate`, 'separate', [['1', 'local', speechWav], ['2', 'remote', speechWav]]);
  await run();
  const ra = await rec(a.q);
  const rb = await rec(b.q);
  const rc = await rec(c.q);
  const files = async (r) => (await db.query('SELECT label, role, file_key, sha256 FROM recording_streams WHERE recording_id = $1 ORDER BY label', [r.id])).rows;
  const fa = await files(ra);
  const meta = JSON.parse(fs.readFileSync(await store.abs(`${ra.archive_key}/metadata.json`), 'utf8'));
  check(ra.state === 'done' && ra.archive_format === 'stereo' && fa.length === 1 && wav.info(await store.abs(fa[0].file_key)).channels === 2,
    'stereo: archived as one stereo WAV', fa.map((f) => f.file_key.split('/').pop()).join(', '));
  check(meta.processing && meta.processing.receivedStreams.map((s) => s.sha256).join() === a.streams.map((s) => s.sha256).join() && meta.processing.combined.left[0] === '1',
    'stereo: the manifest records the streams the logger delivered, with their hashes, and which side went where');
  check(ra.speech_flag === 'one_way' && ra.quality && ra.quality.speech && ra.quality.speech.streams.find((s) => s.role === 'local').speech, 'speech: assessed on the separate sides before combining (one-way here)', ra.speech_flag);
  check(!fs.existsSync(ra.dir), 'queue: staged files removed once archived');
  const fullA = await recordings.get({ can: () => true, has: () => true, at: () => [], units: () => [Number(ra.org_unit_id)] }, ra.id).catch((e) => { console.log(e.message); return null; });
  const rpA = fullA ? await recordings.replayFile(fullA, true) : { error: 'could not load' };
  check(rpA.file && wav.info(rpA.file).channels === 2, 'replay: a stereo archive plays as it is, after its hash check', rpA.error || '');
  const fb = await files(rb);
  check(rb.state === 'done' && rb.archive_format === 'mono' && fb.length === 1 && wav.info(await store.abs(fb[0].file_key)).channels === 1 && rb.speech_flag === 'speech', 'mono: archived as one mixed WAV, speech on both sides');
  const fc = await files(rc);
  check(rc.state === 'done' && rc.archive_format === 'separate' && fc.length === 2, 'separate: one WAV per side, as before');

  // a G.729 call: the frames the logger received are archived unchanged beside the decoded audio
  const frames = crypto.randomBytes(6000);
  const index = crypto.randomBytes(4800);
  const o = await job(`${tag}-original`, 'stereo', [['1', 'local', speechWav], ['2', 'remote', speechWav]],
    { originals: [['original-1.g729', '1-g729', frames], ['original-1-index.bin', '1-index', index]] });
  check(processing.receivedFiles(o.q.payload).length === 4 && processing.receivedFiles(o.q.payload).filter((x) => /^original-/.test(x.file)).every((x) => x.sha256 === o.q.payload.originals.find((y) => y.file === x.file).sha256),
    'originals: the logger is told they were received, with their hashes (so it frees its spool)');
  await run();
  const ro = await rec(o.q);
  const fo = ro && ro.id ? (await db.query('SELECT label, kind, file_key, sha256, size_bytes FROM recording_streams WHERE recording_id = $1 ORDER BY kind, label', [ro.id])).rows : [];
  const kept = fo.filter((x) => x.kind === 'original');
  const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
  check(ro && ro.state === 'done' && fo.filter((x) => x.kind === 'audio').length === 1 && kept.length === 2 && kept.every((x) => x.file_key.includes('/original/')),
    'originals: archived under original/ beside the one stereo WAV', `${ro && ro.state} ${ro && ro.last_error || ''} ${fo.map((x) => x.file_key.split('/').slice(-2).join('/')).join(', ')}`);
  const archived = async (label) => { const x = kept.find((k) => k.label === label); return x ? fs.readFileSync(await store.abs(x.file_key)) : Buffer.alloc(0); };
  check((await archived('1-g729')).equals(frames) && (await archived('1-index')).equals(index) && kept.find((k) => k.label === '1-g729').sha256 === sha(frames),
    'originals: the archived files are byte for byte what the logger sent, under the hashes it gave');
  if (ro && ro.id) {
    const mo = JSON.parse(fs.readFileSync(await store.abs(`${ro.archive_key}/metadata.json`), 'utf8'));
    check(mo.files.filter((x) => x.kind === 'original').length === 2 && mo.processing.originals.length === 2, 'originals: listed in the manifest with the audio');
    const fullO = await recordings.get({ can: () => true, has: () => true, at: () => [], units: () => [Number(ro.org_unit_id)] }, ro.id).catch((e) => { console.log(e.message); return null; });
    const rpO = fullO ? await recordings.replayFile(fullO, true) : { error: 'could not load' };
    check(rpO.file && wav.info(rpO.file).channels === 2, 'originals: the call still replays (the originals are not treated as audio)', rpO.error || '');
  }

  // replay: a stereo archive is served from the archive (seeking does not re-hash); mono and separate are built into stereo
  check(rpA.file === await store.abs(fa[0].file_key), 'replay: a stereo archive is played from the archive itself, not copied');
  const t0 = Date.now();
  const rpA2 = await recordings.replayFile(fullA, true);
  check(rpA2.file === rpA.file && Date.now() - t0 < 50, 'replay: seeking again does not re-check the hash', `${Date.now() - t0} ms`);
  const scope = (r) => ({ can: () => true, has: () => true, at: () => [], units: () => [Number(r.org_unit_id)] });
  for (const [r, label] of [[rb, 'mono'], [rc, 'separate']]) {
    const full = await recordings.get(scope(r), r.id);
    const [p1, p2] = await Promise.all([recordings.replayFile(full, true), recordings.replayFile(full, true)]); // two people press play at once
    const i = p1.file ? wav.info(p1.file) : null;
    const src = wav.info(speechWav);
    let same = !!i;
    if (i && label === 'separate') {
      // left channel = the local side, sample for sample
      const out = fs.readFileSync(p1.file); const inp = fs.readFileSync(speechWav);
      for (let k = 0; k < 8000 && same; k += 97) same = out.readInt16LE(i.dataOffset + k * 4) === inp.readInt16LE(src.dataOffset + k * 2);
    }
    check(i && i.channels === 2 && p2.file === p1.file && Math.abs(i.durationMs - src.durationMs) < 50 && same,
      `replay: a ${label} archive plays as stereo${label === 'separate' ? ', left = local party' : ''} (one build for two players)`, p1.error || (i && `${i.channels} ch, ${i.durationMs} ms`));
    recordings.dropReplayCache(full.uuid);
  }

  // 3b. Silero VAD on real (synthesised) speech, where the energy detector is fooled by noise
  const { execFileSync } = require('child_process');
  const ttsFile = path.join(TMP, 'tts.wav');
  let haveTts = false;
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-Command', `Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; `
      + `$f = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(8000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono); `
      + `$s.SetOutputToWaveFile('${ttsFile}', $f); $s.Speak('Good morning. I would like to buy fifty million euro dollar at one point zero eight five two, value spot. Can you confirm the price? Yes, done. Thank you, that is booked.'); $s.Dispose()`], { timeout: 60000 });
    haveTts = fs.existsSync(ttsFile);
  } catch { /* no Windows speech synthesis here */ }
  const noisy = writeWav('noisebursts.wav', 15, (t) => ((t % 4) < 2.6 ? 0.5 * Math.max(0, Math.sin(2 * Math.PI * 4 * t)) ** 2 * (rnd() * 2 - 1) : 0));
  if (!haveTts) console.log('SKIP  Silero speech checks — Windows speech synthesis is not available to make test speech');
  else {
    const cs = await speech.assessStreams([{ label: '1', role: 'local', path: ttsFile }, { label: '2', role: 'remote', path: noisy }], { speechMinSec: 1, speechEngine: 'silero' });
    const tx = cs.streams.find((x) => x.role === 'local');
    const rx = cs.streams.find((x) => x.role === 'remote');
    check(cs.engine === 'silero' && tx.speech && tx.speechMs > 6000, 'silero: real speech is detected', `${(tx.speechMs / 1000).toFixed(1)} s`);
    check(!rx.speech && rx.energySpeechMs > 5000, 'silero: syllable-shaped noise that fools the energy detector is not speech', `energy said ${(rx.energySpeechMs / 1000).toFixed(1)} s, Silero ${(rx.speechMs / 1000).toFixed(1)} s`);
    check(cs.flag === 'one_way', 'silero: the call is assessed as speech on one side only');
    const ct = await speech.assessStreams([{ label: '1', role: 'local', path: writeWav('tone2.wav', 10, tone(0.3, 1000)) }], { speechMinSec: 1, speechEngine: 'silero' });
    check(ct.flag === 'no_speech', 'silero: a steady tone is not speech');
    const sil = require('../../server/services/silero');
    const real = sil.speechMany;
    sil.speechMany = async () => { throw new Error('model unavailable (test)'); };
    const fb = await speech.assessStreams([{ label: '1', role: 'local', path: ttsFile }], { speechMinSec: 1, speechEngine: 'silero' });
    sil.speechMany = real;
    check(fb.engine === 'energy' && /Silero could not run/.test(fb.note || '') && fb.flag === 'speech', 'silero: if the model cannot run, energy detection is used and the result says so');
  }

  // 4. archive quality: G.711, FLAC and Opus, each replayable
  const g711 = require('../../recorder/lib/g711');
  const alaw = Buffer.alloc(8000 * 6);
  for (let i = 0; i < alaw.length; i++) alaw[i] = Math.floor(rnd() * 256);
  const pcmFromAlaw = Buffer.from(g711.decode(alaw, 'pcma').buffer);
  const alawWav = path.join(TMP, 'from-alaw.wav');
  fs.writeFileSync(alawWav, Buffer.concat([wav.header(pcmFromAlaw.length, RATE, 1), pcmFromAlaw]));
  const sizes = {};
  for (const enc of ['g711', 'flac', 'opus']) {
    const e = await job(`${tag}-${enc}`, 'separate', [['1', 'local', enc === 'g711' ? alawWav : speechWav], ['2', 'remote', enc === 'g711' ? alawWav : speechWav]], { archiveEncoding: enc, opusKbps: 16 });
    e.q.payload.streams.forEach((st) => { st.codec = 'pcma'; });
    await db.query('UPDATE ingest_queue SET payload = $2 WHERE id = $1', [e.q.id, e.q.payload]);
    await run();
    const r = await rec(e.q);
    const fl = r && r.id ? await files(r) : [];
    const { rows: codecs } = r && r.id ? await db.query('SELECT codec, size_bytes, duration_ms FROM recording_streams WHERE recording_id = $1', [r.id]) : { rows: [] };
    sizes[enc] = codecs.reduce((a2, x) => a2 + Number(x.size_bytes), 0);
    const full = r && r.id ? await recordings.get({ can: () => true, has: () => true, at: () => [], units: () => [Number(r.org_unit_id)] }, r.id) : null;
    const rp = full ? await recordings.replayFile(full, true) : { error: 'not archived' };
    const want = { g711: 'pcm_alaw', flac: 'flac', opus: 'opus' }[enc];
    check(r && r.state === 'done' && codecs.length === 2 && codecs.every((x) => x.codec === want) && rp.file && Math.abs(wav.info(rp.file).durationMs - Number(codecs[0].duration_ms)) < 100,
      `archive quality ${enc}: stored as ${want} and replays (decoded after the hash check)`, rp.error || `${fl.map((x) => x.file_key.split('/').pop()).join(', ')} · ${Math.round(sizes[enc] / 1024)} KB`);
    if (enc === 'g711') {
      const stored = fs.readFileSync(await store.abs(fl[0].file_key));
      const di = stored.indexOf(Buffer.from('data'));
      const body = stored.subarray(di + 8, di + 8 + stored.readUInt32LE(di + 4));
      check(body.equals(alaw), 'archive quality g711: the archived A-law is bit for bit the audio as it crossed the network');
    }
    if (full) recordings.dropReplayCache(full.uuid);
  }
  const pcmBytes = 2 * fs.statSync(speechWav).size;
  check(sizes.opus < pcmBytes / 5 && sizes.flac < pcmBytes, 'archive quality: FLAC and Opus are smaller than PCM', `PCM ${Math.round(pcmBytes / 1024)} KB, FLAC ${Math.round(sizes.flac / 1024)} KB, Opus ${Math.round(sizes.opus / 1024)} KB`);

  // 4b. sides at different sample rates (a G.711 and a G.722 leg): brought to the higher rate, both sides kept
  const mx = await job(`${tag}-mixed-rates`, 'stereo', [['1', 'local', speechWav], ['2', 'remote', writeWav('rate16k.wav', 12, tone(0.1, 300), 16000)]]);
  await run();
  const mxr = await rec(mx.q);
  const mxf = mxr.archive_key ? await files(mxr) : [];
  let mxl = 0; let mxrt = 0;
  if (mxf.length) { const p = await store.abs(mxf[0].file_key); const i = wav.info(p); const dd = fs.readFileSync(p).subarray(i.dataOffset); for (let k = 0; k + 3 < dd.length; k += 4) { mxl += Math.abs(dd.readInt16LE(k)); mxrt += Math.abs(dd.readInt16LE(k + 2)); } }
  check(mxr.state === 'done' && mxf.length === 1 && wav.info(await store.abs(mxf[0].file_key)).sampleRate === 16000 && mxl > 0 && mxrt > 0,
    'stereo from an 8 kHz and a 16 kHz side: resampled to 16 kHz, both channels have audio', mxr.last_error || '');

  // 5. a call that can't be combined (a two-channel stream): retried, then archived as received
  const twoCh = path.join(TMP, 'two-channel.wav');
  fs.writeFileSync(twoCh, Buffer.concat([wav.header(8000 * 4 * 12, 8000, 2), Buffer.alloc(8000 * 4 * 12, 1)]));
  const d = await job(`${tag}-fallback`, 'stereo', [['1', 'local', speechWav], ['2', 'remote', twoCh]], { failAfterAttempts: 2 });
  await run();
  const d1 = await rec(d.q);
  check(d1.state === 'parked' && /16-bit mono/.test(d1.last_error || ''), 'fallback: a failed step is retried later', d1.last_error);
  await db.query('UPDATE ingest_queue SET next_attempt_at = now() WHERE id = $1', [d.q.id]);
  await run();
  const d2 = await rec(d.q);
  const dm = d2.archive_key ? JSON.parse(fs.readFileSync(await store.abs(`${d2.archive_key}/metadata.json`), 'utf8')) : {};
  check(d2.state === 'done' && d2.archive_format === 'separate' && (await files(d2)).length === 2 && /archived as received/.test((dm.processing || {}).notes.join(' ')),
    'fallback: after the last attempt it is archived exactly as received, with a note', (dm.processing || {}).notes && dm.processing.notes[0]);

  // clean up the test recordings
  settings.get = realGet;
  for (const r of made.filter((x, i, all) => all.findIndex((y) => y.id === x.id) === i)) {
    for (const t of ['recording_streams', 'recording_participants', 'transcript_segments', 'ingest_sessions']) await db.query(`DELETE FROM ${t} WHERE recording_id = $1`, [r.id]);
    await db.query('DELETE FROM ingest_queue WHERE recording_id = $1', [r.id]);
    await db.query('DELETE FROM recordings WHERE id = $1', [r.id]);
    await store.removeTree(r.archive_key).catch(() => {});
    recordings.dropReplayCache(r.uuid);
  }
  await db.query("DELETE FROM ingest_queue WHERE session_key LIKE 'proc-test-%'");
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(fails ? `\n${fails} failed` : '\nall passed');
  process.exit(fails ? 1 : 0);
})().catch(async (err) => {
  console.error(err);
  // a crash leaves parked jobs: remove them and their files, or they would show as recordings waiting to be archived
  try {
    const db = require('../../server/db').db();
    const { rows } = await db.query("DELETE FROM ingest_queue WHERE session_key LIKE 'proc-test-%' AND state = 'parked' RETURNING dir");
    for (const r of rows) if (r.dir) fs.rmSync(r.dir, { recursive: true, force: true });
  } catch { /* database not open */ }
  process.exit(2);
});
