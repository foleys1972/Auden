#!/usr/bin/env node
'use strict';
/**
 * siprec-sim — native Windows/Linux/macOS SIPREC call generator (stands in for the Mediant SBC).
 *
 *   node test/siprec-sim/siprec-sim.js --target 192.168.1.50:5060 [options]
 *
 * Run with --help for options.
 */
const path = require('path');
const dgram = require('dgram');
const { ClientTransport, buildResponse, header } = require('./sip');
const { createSource, TalkGate } = require('./audio-source');
const { Scheduler } = require('./rtp-stream');
const { SiprecCall, CiscoLeg } = require('./siprec-call');
const { BtTurretCall } = require('./bt-turret-call');

const DEFAULT_AUDIO = path.join(__dirname, '..', 'scenarios', 'pcap', 'g711a.pcap');

const HELP = `
siprec-sim — sends SIPREC recording sessions to a recorder (SRS)

Required:
  --target <host:port>       recorder SIP address

Call options:
  --transport tcp|udp        SIP transport (default tcp — real SIPREC INVITEs exceed the UDP MTU)
  --local-ip <ip>            local address to use (default: the interface that routes to the target)
  --user <name>              Request-URI user part (default srs)
  --calls <n>                total calls (default 1)
  --concurrent <n>           max calls up at once (default = --calls)
  --rate <cps>               new calls per second (default 1)
  --duration <s>             call length in seconds; 0 = until Ctrl+C (hoot line) (default 30)

Media options:
  --codec pcma|pcmu|opus     G.711 variant (default pcma), or Opus (a pre-encoded tone)
  --audio-a <src>            stream 1 (local/trader) audio: tone:<hz> | file.wav[#channel] | file.pcap
  --audio-b <src>            stream 2 (remote/counterparty) audio (default: same as --audio-a)
                             default source: test/scenarios/pcap/g711a.pcap
  --talk <talk/silent ms>    turn-taking: leg A talks first, then leg B (default 3000/3000; "off" = continuous)
  --loss <pct>               drop this % of RTP packets (default 0)
  --reorder <pct>            swap this % of RTP packets with the next one (default 0)

Dialog options:
  --hold-at <s>              send a re-INVITE with a=inactive at this time
  --hold-for <s>             resume (a=sendonly) after this many seconds (default 5)
  --refresh <s>              send refresh re-INVITEs every N seconds (session-timer style)

Participants (RFC 7865 metadata; {n} = call number):
  --party-a "<aor>|<name>"   default "sip:trader{n}@desk.local|Trader {n}"
  --party-b "<aor>|<name>"   default "sip:cpty{n}@bank.example|Counterparty {n}"

Cisco CUCM Built-in-Bridge mode:
  --bt separated|mixed       send each call as a BT IPTrade turret does (FID SIPRec API): IPTrade metadata, UPDATEs
                             when answered / swapped (and, mixed, a second call joining the one stream), BYE with stop times
  --bt-user <login>          UserID / Suid (default trader{n})    --bt-turret <id>   TurretID (default Turret {n})
  --bt-device <id>           IPTrade DeviceID for the whole call, e.g. 10 = loudspeaker 1 (default: handset 1, then handset 2)
  --cisco-bib                send each call as CUCM does: two SIP calls (near end + far end), paired by x-refci
                             near-end extension = user part of --party-a, far-end = user part of --party-b
  --delayed-offer            INVITEs without SDP (the recorder offers; we answer in the ACK)

Metadata (WBA simulator) — announce each call to a running test/wba-sim so it can be correlated:
  --wba-inject <url>         e.g. http://127.0.0.1:8765
  --wba-login <login>        WBA login of the trader (default none)
  --wba-turret <turret>      --wba-local-ext <ext>  --wba-remote-ext <ext>  --wba-direction <dir>
  --wba-no-callid            don't send the SIP Call-ID (forces matching by time + extension, as for Cisco BiB)

Output:
  --json                     print the final summary as JSON
  --quiet                    only print the summary

Examples:
  node test/siprec-sim/siprec-sim.js --target 127.0.0.1:5060 --duration 20 --hold-at 5 --hold-for 3
  node test/siprec-sim/siprec-sim.js --target 10.0.0.5:5060 --calls 200 --rate 10 --duration 300 --loss 0.5
  node test/siprec-sim/siprec-sim.js --target 10.0.0.5:5060 --duration 0 --refresh 900      (24h+ hoot test)
`;

function parseArgs(argv) {
  const flags = new Set(['json', 'quiet', 'help', 'cisco-bib', 'delayed-offer', 'wba-no-callid']);
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new Error(`unexpected argument: ${a}`);
    const key = a.slice(2);
    if (flags.has(key)) { out[key] = true; continue; }
    if (i + 1 >= argv.length) throw new Error(`missing value for ${a}`);
    out[key] = argv[++i];
  }
  return out;
}

function num(v, def, name) {
  if (v === undefined) return def;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`--${name} must be a non-negative number`);
  return n;
}

/** Finds which local address the OS would use to reach the target. */
function routeLocalIp(host) {
  return new Promise((resolve) => {
    const s = dgram.createSocket('udp4');
    s.on('error', () => { s.close(); resolve('127.0.0.1'); });
    s.connect(9, host, () => {
      const ip = s.address().address;
      s.close();
      resolve(ip);
    });
  });
}

function party(spec, n, defAor, defName) {
  const [aor, name] = (spec || `${defAor}|${defName}`).split('|');
  return { aor: aor.replace(/\{n\}/g, n), name: (name || '').replace(/\{n\}/g, n) };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.target) { console.log(HELP); process.exit(args.help ? 0 : 2); }

  const [host, portStr] = args.target.split(':');
  const target = { host, port: Number(portStr || 5060), user: args.user || 'srs' };
  const transportName = (args.transport || 'tcp').toLowerCase();
  if (!['tcp', 'udp'].includes(transportName)) throw new Error('--transport must be tcp or udp');
  const codec = (args.codec || 'pcma').toLowerCase();
  if (!['pcma', 'pcmu', 'opus'].includes(codec)) throw new Error('--codec must be pcma, pcmu or opus');

  const totalCalls = num(args.calls, 1, 'calls');
  const concurrent = num(args.concurrent, totalCalls, 'concurrent') || totalCalls;
  const rate = num(args.rate, 1, 'rate') || 1;
  const durationMs = num(args.duration, 30, 'duration') * 1000;
  const loss = num(args.loss, 0, 'loss') / 100;
  const reorder = num(args.reorder, 0, 'reorder') / 100;
  const holdAtMs = num(args['hold-at'], 0, 'hold-at') * 1000;
  const holdForMs = num(args['hold-for'], 5, 'hold-for') * 1000;
  const refreshMs = num(args.refresh, 0, 'refresh') * 1000;
  const audioA = args['audio-a'] || DEFAULT_AUDIO;
  const audioB = args['audio-b'] || audioA;
  let talk = null;
  if ((args.talk || '3000/3000') !== 'off') {
    const [t, s] = (args.talk || '3000/3000').split('/').map(Number);
    if (!(t > 0) || !(s >= 0)) throw new Error('--talk must be <talkMs>/<silentMs> or off');
    talk = { talkMs: t, silentMs: s };
  }
  const quiet = !!args.quiet;
  const log = (line) => { if (!quiet) console.log(`${new Date().toISOString().slice(11, 23)} ${line}`); };

  // validate audio sources up front
  createSource(audioA); createSource(audioB);

  const localIp = args['local-ip'] || await routeLocalIp(host);
  const transport = new ClientTransport({ transport: transportName, target, localIp });
  await transport.start();
  log(`siprec-sim ${transportName.toUpperCase()} ${localIp}:${transport.localPort} → ${host}:${target.port}  codec=${codec}`);

  const scheduler = new Scheduler();
  const calls = new Map(); // Call-ID → SiprecCall
  const summaries = [];

  transport.on('message', (msg) => {
    const call = calls.get(header(msg, 'call-id'));
    if (call) { call.handleMessage(msg); return; }
    // out-of-dialog OPTIONS keepalive from the recorder
    if (msg.isRequest && msg.method === 'OPTIONS') transport.send(buildResponse(msg, 200, 'OK'));
  });
  transport.on('error', (err) => log(`transport error: ${err.message}`));
  transport.on('close', () => log('TCP connection to recorder closed'));

  const newSource = (spec, offsetMs) => {
    const src = createSource(spec);
    return talk ? new TalkGate(src, { ...talk, offsetMs }) : src;
  };

  let started = 0;
  let stopping = false;
  const running = new Set();

  const ciscoMode = !!args['cisco-bib'];
  /** Tells the WBA simulator about a call (connected now, idle when it ends). */
  const wbaAnnounce = (callId, nearExt) => {
    if (!args['wba-inject']) return { end: async () => {} };
    const callRef = `BT-${Math.floor(1e7 + Math.random() * 9e7)}`;
    const base = {
      call_ref: callRef, sip_call_id: args['wba-no-callid'] ? null : callId, login: args['wba-login'] || null, turret: args['wba-turret'] || null,
      local_extension: args['wba-local-ext'] || nearExt || null, remote_extension: args['wba-remote-ext'] || null,
      call_direction: args['wba-direction'] || 'IntercomDirectConnectedOut',
    };
    const post = (state) => fetch(`${args['wba-inject']}/inject`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ events: [{ ...base, state, time: new Date().toISOString() }] }) }).catch((err) => log(`WBA inject failed: ${err.message}`));
    post(base.call_direction);
    log(`WBA: announced ${callRef}${base.sip_call_id ? ` (sip_call_id ${base.sip_call_id})` : ''}`);
    return { end: () => post('Idle') };
  };
  const launch = (n) => {
    if (ciscoMode) {
      const pa = party(args['party-a'], n, 'sip:1{n}00@cucm.lab', 'Phone {n}');
      const pb = party(args['party-b'], n, 'sip:2{n}00@cucm.lab', 'Far end {n}');
      const user = (p) => (/^sips?:([^@;]+)@/.exec(p.aor) || [])[1];
      const refci = String(20000000 + Math.floor(Math.random() * 79999999));
      const cisco = {
        refci, farRefci: String(Number(refci) + 1), cluster: 'StandAloneCluster',
        nearAddr: user(pa) || `1${n}00`, farAddr: user(pb) || `2${n}00`,
        nearDevice: `SEP0011223344${String(n % 100).padStart(2, '0')}`, farDevice: `SEPAABBCCDDEE${String(n % 100).padStart(2, '0')}`,
      };
      const base = {
        index: n, transport, target, localIp, codec, scheduler, log, durationMs, holdAtMs, holdForMs, refreshMs, loss, reorder,
        delayedOffer: !!args['delayed-offer'],
        sources: [newSource(audioA, 0), newSource(audioB, talk ? talk.talkMs : 0)], participants: [pa, pb],
      };
      const legs = ['near', 'far'].map((l) => new CiscoLeg(base, l, cisco));
      legs.forEach((c) => calls.set(c.callId, c));
      const wba = wbaAnnounce(null, cisco.nearAddr);
      const p = Promise.all(legs.map((c) => c.run())).then(async (sums) => {
        await wba.end();
        sums.forEach((x) => summaries.push(x));
        running.delete(p);
        setTimeout(() => legs.forEach((c) => calls.delete(c.callId)), 5000);
      });
      running.add(p);
      return;
    }
    const btMode = args.bt ? String(args.bt).toLowerCase() : null;
    if (btMode && !['separated', 'mixed'].includes(btMode)) throw new Error('--bt must be separated or mixed');
    const Call = btMode ? BtTurretCall : SiprecCall;
    const call = new Call({
      bt: btMode ? { mode: btMode, user: (args['bt-user'] || 'trader{n}').replace(/\{n\}/g, n), turret: (args['bt-turret'] || 'Turret {n}').replace(/\{n\}/g, n), ...(args['bt-device'] !== undefined ? { device: Number(args['bt-device']) } : {}) } : undefined,
      index: n,
      transport, target, localIp, codec, scheduler, log,
      durationMs, holdAtMs, holdForMs, refreshMs, loss, reorder,
      // leg B is offset by half a cycle so the two parties take turns
      sources: [newSource(audioA, 0), newSource(audioB, talk ? talk.talkMs : 0)],
      participants: [
        party(args['party-a'], n, 'sip:trader{n}@desk.local', 'Trader {n}'),
        party(args['party-b'], n, 'sip:cpty{n}@bank.example', 'Counterparty {n}'),
      ],
    });
    calls.set(call.callId, call);
    const wba = wbaAnnounce(call.callId, null);
    const p = call.run().then(async (summary) => {
      await wba.end();
      summaries.push(summary);
      running.delete(p);
      setTimeout(() => calls.delete(call.callId), 5000); // absorb late retransmissions
    });
    running.add(p);
  };

  const onSigint = async () => {
    if (stopping) process.exit(130);
    stopping = true;
    log('stopping — sending BYE on all calls (Ctrl+C again to abort)');
    await Promise.all([...calls.values()].map((c) => c.stop()));
  };
  process.on('SIGINT', onSigint);

  const progress = setInterval(() => {
    const sent = [...calls.values()].reduce((n, c) => n + c.streams.reduce((m, s) => m + s.stats.sent, 0), 0);
    log(`progress: ${running.size} active, ${summaries.length}/${totalCalls} done, ${sent} RTP packets sent on active calls`);
  }, 10000);

  // pacing: new calls at --rate, capped at --concurrent
  await new Promise((resolve) => {
    const gap = 1000 / rate;
    const tick = () => {
      if (stopping || started >= totalCalls) { resolve(); return; }
      if (running.size < concurrent) launch(++started);
      setTimeout(tick, gap);
    };
    tick();
  });
  while (running.size) await Promise.race(running); // eslint-disable-line no-await-in-loop
  clearInterval(progress);
  transport.close();
  scheduler.halt();

  const failed = summaries.filter((s) => s.error);
  const totals = summaries.reduce((t, s) => {
    for (const st of s.streams || []) { t.sent += st.sent; t.dropped += st.dropped; t.reordered += st.reordered; t.late += st.late; }
    return t;
  }, { sent: 0, dropped: 0, reordered: 0, late: 0 });
  const result = { calls: summaries.length, failed: failed.length, rtp: totals, failures: failed.map((f) => ({ call: f.index, error: f.error })), perCall: summaries };

  if (args.json) console.log(JSON.stringify(result, null, 2));
  else {
    console.log(`\nCalls: ${result.calls}  failed: ${result.failed}`);
    console.log(`RTP: ${totals.sent} sent, ${totals.dropped} dropped (injected), ${totals.reordered} reordered (injected), ${totals.late} sent late (>20 ms behind schedule)`);
    for (const f of result.failures) console.log(`  call ${f.call}: ${f.error}`);
  }
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error(`siprec-sim: ${err.message}`);
  process.exit(2);
});
