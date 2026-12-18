'use strict';
/**
 * Evidence exports: an AES-256 encrypted ZIP per request containing, for each recording,
 * the archived stream WAVs, metadata.json and transcript, plus a top-level manifest with
 * the SHA-256 of every file. Built in the background; the password is never stored.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');
const archiver = require('archiver');
const { db } = require('../db');
const store = require('./archive-store');
const settings = require('./settings');
const audit = require('./audit');
const paths = require('../paths');
const seal = require('./evidence-seal');

let encryptedRegistered = false;
/** Plain ZIP, or AES-256 ZIP (opens in 7-Zip/WinZip; Windows Explorer cannot open AES ZIPs). */
function createZip(encrypted, password) {
  if (!encrypted) return archiver('zip', { zlib: { level: 6 } });
  if (!encryptedRegistered) {
    archiver.registerFormat('zip-encrypted', require('archiver-zip-encrypted'));
    encryptedRegistered = true;
  }
  return archiver.create('zip-encrypted', { zlib: { level: 6 }, encryptionMethod: 'aes256', password });
}

/** Re-hashes every archived file before it goes into an export. */
async function collect(recordingIds) {
  const { rows: recs } = await db().query(
    `SELECT r.id, r.uuid, r.archive_key, r.status, r.manifest_sha256, r.start_time, r.call_group FROM recordings r
     WHERE r.id = ANY($1::bigint[]) ORDER BY r.start_time`, [recordingIds],
  );
  const items = [];
  for (const r of recs) {
    if (r.status !== 'archived') throw new Error(`recording ${r.uuid} is ${r.status} and cannot be exported`);
    const { rows: streams } = await db().query('SELECT label, file_key, sha256, kind FROM recording_streams WHERE recording_id = $1 ORDER BY kind, label', [r.id]);
    // same layout as the archive: audio/, original/, chat/, attachments/
    const files = streams.map((s) => ({ key: s.file_key, sha256: s.sha256, name: s.file_key.slice(r.archive_key.length + 1) }));
    files.push({ key: `${r.archive_key}/metadata.json`, sha256: r.manifest_sha256, name: 'metadata.json' });
    const transcriptKey = `${r.archive_key}/transcript.json`;
    if (await store.exists(transcriptKey)) files.push({ key: transcriptKey, sha256: null, name: 'transcript.json' });
    for (const f of files) {
      const actual = await store.hashFile(f.key);
      if (!actual) throw new Error(`archived file missing: ${f.key}`);
      if (f.sha256 && actual !== f.sha256) throw new Error(`integrity check failed for ${f.key}`);
      f.sha256 = actual;
    }
    items.push({ ...r, files });
  }
  if (items.length !== recordingIds.length) throw new Error('some recordings no longer exist');
  return items;
}

/**
 * The whole call joined into one stereo WAV from its parts' archived audio (each part hash-checked first).
 * @returns {Promise<{file:string, sha256:string, joins:object[]}>}
 */
async function joinedCall(parts) {
  const recordings = require('./recordings');
  const callParts = require('./call-parts');
  const call = { parts: parts.map((p, i) => ({ id: p.id, uuid: p.uuid, status: p.status, start_time: p.start_time, index: i + 1 })) };
  const out = await callParts.replayCall(call, async (p) => {
    const { rows: streams } = await db().query('SELECT id, label, role, sha256, kind FROM recording_streams WHERE recording_id = $1 ORDER BY kind, label', [p.id]);
    return recordings.replayFile({ ...p, streams: streams.filter((s) => s.kind === 'audio') }, true);
  });
  if (out.error) throw new Error(`joining the parts of call ${parts[0].uuid} failed: ${out.error}`);
  const hash = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(out.file), hash);
  return { file: out.file, sha256: hash.digest('hex'), joins: out.joins || [] };
}

async function build(exportId, password) {
  const { rows: [ex] } = await db().query(
    `SELECT e.*, u.username FROM exports e JOIN users u ON u.id = e.requested_by WHERE e.id = $1`, [exportId],
  );
  await db().query("UPDATE exports SET status = 'building' WHERE id = $1", [exportId]);
  const fileKey = `${ex.uuid}.zip`;
  const outPath = path.join(paths.exportsDir(), fileKey);
  try {
    const items = await collect(ex.recording_ids);
    // recordings archived in the last few minutes are sealed now, so the export can prove every one of them
    await seal.runOnce(null).catch(() => {});
    const evidence = await seal.bundleFor(items.map((it) => it.id));
    const archive = createZip(ex.encrypted, password);
    const out = fs.createWriteStream(outPath, { flags: 'wx' });
    const done = new Promise((resolve, reject) => {
      out.on('close', resolve);
      archive.on('error', reject);
      out.on('error', reject);
    });
    archive.pipe(out);
    const manifest = {
      export: ex.uuid, requestedBy: ex.username, reason: ex.reason, createdAt: new Date().toISOString(),
      recordings: [],
    };
    // a call moved between loggers: its parts in one call folder (part-1, part-2 …), each exactly as archived, plus the
    // whole call joined into one file for listening (derived from the parts, which remain the evidence)
    const calls = new Map();
    for (const it of items) if (it.call_group) { if (!calls.has(it.call_group)) calls.set(it.call_group, []); calls.get(it.call_group).push(it); }
    for (const [g, parts] of calls) if (parts.length < 2) calls.delete(g);
    const stamp = (d) => d.toISOString().replace(/[:.]/g, '-');
    const callFolder = (parts) => `${stamp(parts[0].start_time)}_call_${parts[0].uuid}`;
    manifest.calls = [];
    for (const parts of calls.values()) {
      const folder = callFolder(parts);
      const joined = await joinedCall(parts);
      archive.file(joined.file, { name: `${folder}/call-joined.wav` });
      manifest.calls.push({
        folder, parts: parts.map((p, i) => ({ part: i + 1, uuid: p.uuid, folder: `${folder}/part-${i + 1}_${stamp(p.start_time)}_${p.uuid}` })),
        joined: { path: `${folder}/call-joined.wav`, sha256: joined.sha256, derived: true, joins: joined.joins,
          note: 'Stereo WAV (left = local, right = remote) of the whole call, built from the parts for listening. The parts are the archived evidence.' },
      });
    }
    for (const it of items) {
      const inCall = it.call_group && calls.get(it.call_group);
      const folder = inCall
        ? `${callFolder(inCall)}/part-${inCall.indexOf(it) + 1}_${stamp(it.start_time)}_${it.uuid}`
        : `${stamp(it.start_time)}_${it.uuid}`;
      const entry = { uuid: it.uuid, folder, files: [], ...(inCall ? { callPart: inCall.indexOf(it) + 1, callParts: inCall.length } : {}) };
      for (const f of it.files) {
        if (f.name === 'transcript.json' && !ex.include_transcripts) continue;
        archive.file(await store.abs(f.key), { name: `${folder}/${f.name}` });
        entry.files.push({ path: `${folder}/${f.name}`, sha256: f.sha256 });
      }
      manifest.recordings.push(entry);
    }
    archive.append(JSON.stringify(manifest, null, 2), { name: 'manifest.json' });
    // each recording's proof, the signed seals they point to, the public keys, and a script that checks it all offline
    archive.append(JSON.stringify(evidence, null, 2), { name: 'evidence/seals.json' });
    archive.file(require('../paths').app('server', 'services', 'evidence-verify-offline.js'), { name: 'evidence/verify.js' });
    archive.append([
      'Voice recording evidence export',
      `Export: ${ex.uuid}`,
      `Requested by: ${ex.username}`,
      `Reason: ${ex.reason}`,
      `Recordings: ${items.length}`,
      '',
      'manifest.json lists the SHA-256 hash of every file. Each recording folder also contains',
      'metadata.json as written to the archive when the call was recorded.',
      'Audio: 16-bit PCM WAV, G.711 WAV, FLAC or Ogg Opus, as set when the call was archived (metadata.json: processing.encoding);',
      'either one file per side (stream-1 = local party / TX, stream-2 = remote party / RX),',
      'or one combined file (stream-call.wav): stereo with TX on the left and RX on the right, or a mono mix.',
      'metadata.json says which (archiveFormat) and lists the streams the recorder delivered, with their hashes.',
      'Imported items also hold the platform\'s original file (original/). Chats hold each delivery as',
      'received (chat/chat-NNNN.json, write-once) and their attachments (attachments/).',
      '',
      'A call moved between loggers mid-call (maintenance or a failover) was archived in parts. Its folder holds one',
      'part-N folder per part, exactly as archived, and call-joined.wav: the whole call joined into one stereo file',
      'for listening. It is derived from the parts (manifest.json: calls[].joined lists how the parts were joined);',
      'the parts are the evidence.',
      '',
      'Proof of integrity: evidence/seals.json holds, for each recording, its place in a signed seal the recording',
      'system made when the call was archived. To check the whole export without the recording system, extract it',
      'and run:  node evidence/verify.js   (Node.js 18 or later). It prints the fingerprint of the sealing key:',
      'compare that with the fingerprint your firm holds separately.',
      '',
    ].join('\r\n'), { name: 'README.txt' });
    await archive.finalize();
    await done;
    // hash the finished ZIP as a stream: it can be far larger than readFileSync allows
    const hash = crypto.createHash('sha256');
    await pipeline(fs.createReadStream(outPath), hash);
    const sha256 = hash.digest('hex');
    const zipBytes = fs.statSync(outPath).size;
    const { expiryDays } = await settings.get('export');
    await db().query(
      `UPDATE exports SET status = 'ready', file_key = $2, size_bytes = $3, sha256 = $4, completed_at = now(),
         expires_at = now() + ($5 || ' days')::interval WHERE id = $1`,
      [exportId, fileKey, zipBytes, sha256, String(expiryDays)],
    );
    await audit.record({ user: null, action: 'export.ready', targetType: 'export', targetId: ex.uuid, details: { sha256, bytes: zipBytes } });
  } catch (err) {
    fs.rmSync(outPath, { force: true });
    await db().query("UPDATE exports SET status = 'failed', error = $2, completed_at = now() WHERE id = $1", [exportId, err.message]);
    await audit.record({ user: null, action: 'export.failed', targetType: 'export', targetId: ex.uuid, details: { error: err.message } });
  }
}

/** Deletes expired export files. */
async function expire() {
  const { rows } = await db().query("SELECT id, uuid, file_key FROM exports WHERE status = 'ready' AND expires_at < now()");
  for (const e of rows) {
    if (e.file_key) fs.rmSync(path.join(paths.exportsDir(), e.file_key), { force: true });
    await db().query("UPDATE exports SET status = 'expired' WHERE id = $1", [e.id]);
    await audit.record({ user: null, action: 'export.expired', targetType: 'export', targetId: e.uuid });
  }
  return rows.length;
}

/** Exports interrupted by a restart can't be resumed (the password is gone). */
async function failInterrupted() {
  await db().query(
    "UPDATE exports SET status = 'failed', error = 'interrupted by server restart — create the export again', completed_at = now() WHERE status IN ('pending','building')",
  );
}

module.exports = { build, expire, failInterrupted };
