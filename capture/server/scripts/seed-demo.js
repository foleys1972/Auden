#!/usr/bin/env node
'use strict';
/**
 * Fills an empty console database with a demo trading floor: org tree, traders, lines,
 * users for each role, ~60 recordings with real speech audio and transcripts, a few
 * recordings past retention (one under legal hold) — all through the real ingest path.
 *
 *   node server/scripts/seed-demo.js [--recordings 60] [--force]
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const pino = require('pino');
const dbm = require('../db');
const auth = require('../auth');
const { ingest } = require('../services/ingest');
const holds = require('../services/holds');
const audit = require('../services/audit');
const wav = require('../services/wav');
const { createSource, TalkGate } = require('../../test/siprec-sim/audio-source');

const log = pino({ level: 'info' });
const args = process.argv.slice(2);
const N = Number(args[args.indexOf('--recordings') + 1]) || 60;
const FORCE = args.includes('--force');
const SPEECH = path.join(__dirname, '..', '..', 'test', 'scenarios', 'pcap', 'g711a.pcap');
const TURN_MS = 3000;

const pick = (a) => a[Math.floor(Math.random() * a.length)];
const between = (a, b) => a + Math.floor(Math.random() * (b - a + 1));

const PHRASES = {
  rates: ['Can you show me a price in five year euro swaps', "I'm 2.85 bid, 2.87 offered", 'Done, fifty million at 2.86',
    'What are you seeing in the ten year gilt', 'Bund futures just ticked lower', 'Give me a level on the 2s10s steepener',
    'Confirming fifty million five year receiver', 'Let me check with the desk and come back'],
  fx: ['Euro dollar one oh eight fifty, fifty two', 'Mine twenty five cable at one twenty seven ten', 'Yours fifty dollar yen',
    'Can I get a price in one month euro sterling forwards', 'Done, confirm at one oh eight five one', 'Spot is moving, refreshing the price'],
  credit: ['Where is the five year CDX trading', 'Bid for ten million of the 2031 bonds', 'I can offer them at plus one twenty five',
    'Let me work the order', 'Done, ten million at one twenty four'],
  equities: ['Working a block in the index', 'Can you show me a risk price', 'Done, two hundred thousand shares at the close',
    'Volume is light this morning', 'Confirming the cross at forty two fifteen'],
};

function writeWav(file, samples) {
  const data = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
  fs.writeFileSync(file, Buffer.concat([wav.header(data.length, 8000, 1), data]));
}

/** Two mono streams that take turns, plus a transcript aligned to the turns. */
function makeCall(dir, durationSec, phrases, localName, remoteName) {
  const samples = durationSec * 8000;
  const local = new TalkGate(createSource(SPEECH), { talkMs: TURN_MS, silentMs: TURN_MS, offsetMs: 0 }).read(samples);
  const remote = new TalkGate(createSource(SPEECH), { talkMs: TURN_MS, silentMs: TURN_MS, offsetMs: TURN_MS }).read(samples);
  const a = path.join(dir, 'stream-1.wav');
  const b = path.join(dir, 'stream-2.wav');
  writeWav(a, local);
  writeWav(b, remote);
  const transcript = [];
  for (let t = 0, turn = 0; t + 1000 < durationSec * 1000; t += TURN_MS, turn++) {
    const isLocal = turn % 2 === 0;
    transcript.push({
      streamLabel: isLocal ? '1' : '2', speaker: isLocal ? localName : remoteName,
      startMs: t + 200, endMs: Math.min(t + TURN_MS - 300, durationSec * 1000), text: pick(phrases),
      confidence: Number((0.82 + Math.random() * 0.16).toFixed(2)),
    });
  }
  return { a, b, transcript };
}

async function main() {
  await dbm.open(log);
  const rootId = await require('../bootstrap')(log);
  const db = dbm.db();
  const { rows: [{ n }] } = await db.query('SELECT COUNT(*)::int AS n FROM recordings');
  if (n > 0 && !FORCE) {
    log.warn(`database already has ${n} recordings — use --force to add demo data anyway`);
    return;
  }

  // ---------------------------------------------------------------- org tree
  const unit = async (parentId, type, name, retentionDays = null) => {
    const { rows: [u] } = await db.query(
      `INSERT INTO org_units (parent_id, type, name, retention_days) VALUES ($1,$2,$3,$4)
       ON CONFLICT ((COALESCE(parent_id, 0)), (lower(name))) DO UPDATE SET type = EXCLUDED.type RETURNING id`,
      [parentId, type, name, retentionDays],
    );
    return u.id;
  };
  await db.query("UPDATE org_units SET name = 'Northbridge Capital' WHERE id = $1 AND name = 'Firm'", [rootId]);
  const emea = await unit(rootId, 'region', 'EMEA');
  const london = await unit(emea, 'site', 'London');
  const rates = await unit(london, 'desk', 'Rates');
  const swaps = await unit(rates, 'team', 'Swaps');
  const govies = await unit(rates, 'team', 'Govies');
  const fx = await unit(london, 'desk', 'FX');
  const credit = await unit(london, 'desk', 'Credit', 2555); // 7 years
  const amer = await unit(rootId, 'region', 'Americas');
  const ny = await unit(amer, 'site', 'New York');
  const equities = await unit(ny, 'desk', 'Equities');

  const desks = {
    rates: { units: [swaps, govies], phrases: PHRASES.rates, cps: ['Barclays', 'BGC Partners', 'Tullett Prebon', 'Deutsche Bank'] },
    fx: { units: [fx], phrases: PHRASES.fx, cps: ['Citi FX', 'HSBC', 'UBS', 'Tullett Prebon'] },
    credit: { units: [credit], phrases: PHRASES.credit, cps: ['Goldman Sachs', 'JP Morgan', 'Tradeweb'] },
    equities: { units: [equities], phrases: PHRASES.equities, cps: ['Morgan Stanley', 'Jefferies', 'Instinet'] },
  };

  // ---------------------------------------------------------------- traders & lines
  const people = {
    rates: [['jharper', 'James Harper', swaps], ['aokafor', 'Ada Okafor', swaps], ['tlindqvist', 'Tove Lindqvist', govies], ['rmehta', 'Rohan Mehta', govies]],
    fx: [['sdubois', 'Sophie Dubois', fx], ['kwatanabe', 'Kenji Watanabe', fx]],
    credit: [['mobrien', "Maeve O'Brien", credit], ['dkowalski', 'Dawid Kowalski', credit]],
    equities: [['jrivera', 'Javier Rivera', equities], ['ecarter', 'Emma Carter', equities]],
  };
  let turret = 100;
  for (const [desk, list] of Object.entries(people)) {
    desks[desk].traders = [];
    for (const [login, name, ou] of list) {
      turret++;
      const { rows: [t] } = await db.query(
        `INSERT INTO traders (org_unit_id, login, display_name, turret, extension) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT ((lower(login))) DO UPDATE SET display_name = EXCLUDED.display_name RETURNING id, display_name, login`,
        [ou, login, name, `T-${turret}`, `4${turret}`],
      );
      desks[desk].traders.push({ ...t, ou });
    }
  }
  let ext = 7000;
  for (const [desk, d] of Object.entries(desks)) {
    d.lines = [];
    const specs = [
      ['hoot', `${desk[0].toUpperCase()}${desk.slice(1)} broker hoot`, d.cps[1]],
      ...d.cps.map((cp) => [pick(['ard', 'mrd']), `${cp} ${desk}`, cp]),
    ];
    for (const [type, name, cp] of specs) {
      ext++;
      const { rows: [l] } = await db.query(
        `INSERT INTO lines (org_unit_id, name, type, local_extension, remote_extension, counterparty, turret)
         VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT ((lower(name))) DO UPDATE SET type = EXCLUDED.type
         RETURNING id, name, type, counterparty, org_unit_id`,
        [d.units[0], name, type, String(ext), String(ext + 1000), cp, `T-${100 + d.lines.length}`],
      );
      d.lines.push(l);
    }
  }

  // ---------------------------------------------------------------- users (one per role)
  const demoPassword = crypto.randomBytes(9).toString('base64url');
  const users = [['c.officer', 'Chris Officer', 'Compliance officer', rootId], ['rates.super', 'Rates Supervisor', 'Supervisor', rates], ['i.auditor', 'Iris Auditor', 'Auditor', rootId]];
  for (const [username, name, role, ou] of users) {
    const { rows: [u] } = await db.query(
      `INSERT INTO users (username, display_name, password_hash, org_unit_id, must_change_password)
       VALUES ($1,$2,$3,$4,true) ON CONFLICT ((lower(username))) DO NOTHING RETURNING id`,
      [username, name, await auth.hashPassword(demoPassword), ou],
    );
    if (u) {
      await db.query('INSERT INTO user_grants (user_id, role_id, org_unit_id) SELECT $1, id, $2 FROM roles WHERE name = $3 ON CONFLICT DO NOTHING', [u.id, ou, role]);
    }
  }

  // ---------------------------------------------------------------- recordings
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-seed-'));
  const deskNames = Object.keys(desks);
  const make = async (startTime, desk, overrides = {}) => {
    const d = desks[desk];
    const trader = overrides.trader || pick(d.traders);
    const line = overrides.line || pick(d.lines);
    const dur = overrides.durationSec || between(8, 60);
    const dir = fs.mkdtempSync(path.join(tmp, 'c-'));
    const call = makeCall(dir, dur, d.phrases, trader.display_name, line.counterparty);
    const out = await ingest({
      startTime: startTime.toISOString(),
      sipCallId: `${crypto.randomBytes(8).toString('hex')}@sbc.lab`,
      callRef: `BT-${between(1000000, 9999999)}`,
      lineId: line.id,
      traderLogin: trader.login,
      direction: line.type === 'hoot' ? 'internal' : pick(['inbound', 'outbound']),
      localParty: `${trader.display_name} (${trader.login})`,
      remoteParty: `${line.counterparty} desk`,
      counterparty: line.counterparty,
      streams: [
        { label: '1', role: 'local', aor: `sip:${trader.login}@turret.local`, name: trader.display_name, path: call.a },
        { label: '2', role: 'remote', aor: `sip:${line.remote_extension || 'cpty'}@sbc.lab`, name: line.counterparty, path: call.b },
      ],
      transcript: call.transcript,
    });
    fs.rmSync(dir, { recursive: true, force: true });
    return out;
  };

  const now = Date.now();
  for (let i = 0; i < N; i++) {
    const t = new Date(now - Math.random() * 30 * 86400000);
    t.setUTCHours(between(7, 17), between(0, 59), between(0, 59));
    await make(t, pick(deskNames));
    if ((i + 1) % 10 === 0) log.info(`seeded ${i + 1}/${N} recordings`);
  }

  // recordings older than 5 years: due for purge; one trader's calls are under legal hold
  const old = (days) => new Date(now - days * 86400000);
  const heldTrader = desks.fx.traders[0];
  const oldRecs = [
    await make(old(1840), 'fx', { trader: heldTrader }),
    await make(old(1838), 'fx', { trader: heldTrader }),
    await make(old(1835), 'rates'),
    await make(old(1833), 'equities'),
  ];
  // retention is fixed at ingest from the start time, so these are already past retention
  const { rows: [admin] } = await db.query("SELECT u.id, u.username FROM users u JOIN user_grants g ON g.user_id = u.id JOIN roles r ON r.id = g.role_id WHERE r.name = 'Administrator' ORDER BY u.id LIMIT 1");
  const { rows: [{ id: allOrg }] } = await db.query('SELECT array_agg(id) AS id FROM org_units');
  await dbm.tx(async (c) => {
    const scope = { type: 'trader', ids: [heldTrader.id], from: null, to: null };
    const { rows: [h] } = await c.query(
      `INSERT INTO legal_holds (name, case_ref, reason, scope, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
      ['FX fixing enquiry', 'FCA-2021-044', 'Regulator information request covering all calls of the named trader', scope, admin.id],
    );
    const added = await holds.materialise(c, h.id, scope, allOrg);
    await audit.record({ user: admin, action: 'hold.created', targetType: 'legal_hold', targetId: h.id, details: { name: 'FX fixing enquiry', scope, recordings: added, demo: true } }, c);
  });
  fs.rmSync(tmp, { recursive: true, force: true });

  log.info(`demo data ready: ${N + oldRecs.length} recordings (${oldRecs.length} past retention, 2 of them on legal hold)`);
  log.info(`demo users c.officer (compliance), rates.super (supervisor, Rates desk only), i.auditor (auditor) — password: ${demoPassword} (must be changed at first sign-in)`);
}

main().then(() => dbm.close()).catch(async (err) => {
  console.error('seed failed:', err);
  await dbm.close();
  process.exit(1);
});
