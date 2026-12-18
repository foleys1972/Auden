#!/usr/bin/env node
'use strict';
/**
 * Adds demo integrations to an existing demo database:
 *  - "London WBA" (BT TradeSense, failover pool of 2) with WBA login mappings for EMEA traders
 *  - "New York CUCM" (Cisco, publisher + 2 subscribers) with extension mappings — 1234 → Alex Morgan
 *  - "Lab SBC" (generic SIPREC, the Mediant at 192.168.1.20)
 * and ingests a few Cisco calls: one resolved through extension 1234, one from an unmapped extension.
 *
 *   node server/scripts/seed-integrations.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const pino = require('pino');
const dbm = require('../db');
const secrets = require('../services/secrets');
const types = require('../services/integration-types');
const { ingest } = require('../services/ingest');
const wav = require('../services/wav');
const { createSource, TalkGate } = require('../../test/siprec-sim/audio-source');

const log = pino({ level: 'info' });
const SPEECH = path.join(__dirname, '..', '..', 'test', 'scenarios', 'pcap', 'g711a.pcap');

function writeWav(file, samples) {
  const data = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
  fs.writeFileSync(file, Buffer.concat([wav.header(data.length, 8000, 1), data]));
}

async function main() {
  await dbm.open(log);
  const db = dbm.db();
  const { rows: [exists] } = await db.query('SELECT COUNT(*)::int AS n FROM integrations');
  if (exists.n) { log.warn('integrations already exist — nothing to do'); return; }
  const unit = async (name) => (await db.query('SELECT id FROM org_units WHERE name = $1', [name])).rows[0];
  const emea = await unit('EMEA');
  const americas = await unit('Americas');
  const equities = await unit('Equities');
  const root = (await db.query('SELECT id FROM org_units WHERE parent_id IS NULL')).rows[0];
  if (!emea || !americas || !equities) throw new Error('run the main demo seed first (npm run console:seed)');

  const add = async (type, name, orgUnitId, poolMode, config, secret, endpoints) => {
    const { rows: [i] } = await db.query(
      `INSERT INTO integrations (type, name, org_unit_id, enabled, pool_mode, config, secrets) VALUES ($1,$2,$3,true,$4,$5,$6) RETURNING *`,
      [type, name, orgUnitId, poolMode, config, secrets.seal(secret)],
    );
    for (const [n, address, priority] of endpoints) {
      await db.query('INSERT INTO integration_endpoints (integration_id, name, address, priority) VALUES ($1,$2,$3,$4)', [i.id, n, address, priority]);
    }
    return i;
  };
  const wba = await add('bt_wba', 'London WBA', emea.id, 'failover', { reconnectSeconds: 5 }, { token: crypto.randomBytes(16).toString('hex') },
    [['wba-primary', 'wss://wba1.lon.example.net/api', 1], ['wba-secondary', 'wss://wba2.lon.example.net/api', 2]]);
  const cucm = await add('cisco_cucm', 'New York CUCM', americas.id, 'failover',
    { port: 8443, axlVersion: '14.0', username: 'axl-recorder', recordingProfile: 'SIPREC-to-recorder', verifyTls: true }, { password: crypto.randomBytes(12).toString('hex') },
    [['publisher', 'cucm-pub.nyc.example.net', 1], ['subscriber-1', 'cucm-sub1.nyc.example.net', 2], ['subscriber-2', 'cucm-sub2.nyc.example.net:8443', 2]]);
  await add('sip', 'Lab SBC', root.id, 'all_active', { notes: 'AudioCodes Mediant 800B (lab, not SIPREC-licensed yet)' }, {},
    [['mediant-lab', '192.168.1.20', 1]]);

  // people & mappings
  const { rows: [alex] } = await db.query(
    `INSERT INTO traders (org_unit_id, login, display_name, turret, extension) VALUES ($1,'amorgan','Alex Morgan','T-200','1234')
     ON CONFLICT ((lower(login))) DO UPDATE SET display_name = EXCLUDED.display_name RETURNING id`, [equities.id],
  );
  const map = (i, traderId, kind, value, from) => db.query(
    `INSERT INTO trader_identities (trader_id, integration_id, kind, value, value_norm, valid_from) VALUES ($1,$2,$3,$4,$5,$6)`,
    [traderId, i.id, kind, value, types.normalize(kind, value), from],
  );
  const longAgo = new Date(Date.now() - 400 * 86400000).toISOString();
  await map(cucm, alex.id, 'extension', '1234', longAgo);
  const { rows: nyTraders } = await db.query("SELECT t.id, t.login FROM traders t JOIN org_units o ON o.id = t.org_unit_id WHERE o.name = 'Equities' AND t.login <> 'amorgan' ORDER BY t.login");
  let ext = 1235;
  for (const t of nyTraders) await map(cucm, t.id, 'extension', String(ext++), longAgo);
  const { rows: emeaTraders } = await db.query(
    `SELECT t.id, t.login FROM traders t WHERE t.org_unit_id IN (WITH RECURSIVE s AS (SELECT id FROM org_units WHERE id = $1
       UNION ALL SELECT o.id FROM org_units o JOIN s ON o.parent_id = s.id) SELECT id FROM s)`, [emea.id],
  );
  for (const t of emeaTraders) await map(wba, t.id, 'login', t.login, longAgo);

  // a few Cisco calls: resolved by extension, plus unmapped extensions for the work list
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-int-'));
  const { rows: [line] } = await db.query("SELECT id FROM lines WHERE org_unit_id = $1 AND type <> 'hoot' LIMIT 1", [equities.id]);
  const calls = [['1234', 'Morgan Stanley', 2], ['1234', 'Jefferies', 1], ['1240', 'Instinet', 0.5], ['1241', 'Jefferies', 0.2]];
  for (const [extn, cp, daysAgo] of calls) {
    const dir = fs.mkdtempSync(path.join(tmp, 'c-'));
    const n = 25 * 8000;
    writeWav(path.join(dir, 'a.wav'), new TalkGate(createSource(SPEECH), { talkMs: 3000, silentMs: 3000 }).read(n));
    writeWav(path.join(dir, 'b.wav'), new TalkGate(createSource(SPEECH), { talkMs: 3000, silentMs: 3000, offsetMs: 3000 }).read(n));
    const out = await ingest({
      startTime: new Date(Date.now() - daysAgo * 86400000).toISOString(), sipCallId: `${crypto.randomBytes(8).toString('hex')}@cucm`,
      integrationId: cucm.id, identities: [{ kind: 'extension', value: extn }], lineId: line && line.id,
      direction: 'outbound', localParty: `ext ${extn}`, remoteParty: `${cp} desk`, counterparty: cp,
      streams: [{ label: '1', role: 'local', aor: `sip:${extn}@cucm`, path: path.join(dir, 'a.wav') }, { label: '2', role: 'remote', path: path.join(dir, 'b.wav') }],
    });
    log.info(`ingested Cisco call from extension ${extn} → ${out.uuid}`);
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  log.info('demo integrations ready: London WBA, New York CUCM (1234 → Alex Morgan), Lab SBC; extensions 1240/1241 left unmapped');
}

main().then(() => dbm.close()).catch(async (err) => { console.error('seed failed:', err); await dbm.close(); process.exit(1); });
