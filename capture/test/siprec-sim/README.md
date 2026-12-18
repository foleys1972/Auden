# siprec-sim

A SIPREC call generator that stands in for the AudioCodes Mediant while the lab SBC has no SIPREC licence. It runs natively on Windows (Node.js only — no SIPp, Docker or WSL) and acts as the **SRC**: it sends SIPREC INVITEs and two G.711 RTP streams to the recorder under test.

It replaces the SIPp scenarios in `test/scenarios/`. SIPp has no native Windows build, sends only one audio stream per call, and those scenarios use non-standard metadata.

## What a simulated call does

- INVITE over **TCP** (default) or UDP, with `Require: siprec`, `Contact: …;+sip.src` and a `multipart/mixed` body:
  - SDP with two `sendonly` audio streams, `a=label:1` (trader) and `a=label:2` (counterparty), G.711 A-law or µ-law + `telephone-event`
  - RFC 7865 `application/rs-metadata+xml`: session, two participants with names, streams, and participant↔stream associations
- Two RTP streams at 20 ms packets, from speech (default: `test/scenarios/pcap/g711a.pcap`), a WAV file or a tone
- Turn-taking: the trader talks for 3 s, then the counterparty for 3 s (change with `--talk`), so VAD and speaker labelling have something realistic to work on
- Optional injected packet loss and reordering, hold/resume re-INVITEs (`a=inactive`), periodic refresh re-INVITEs, and calls that run until Ctrl+C (hoot lines)
- Answers recorder-initiated BYE, re-INVITE, UPDATE and OPTIONS

## Usage

```powershell
# one 30 s call
node test\siprec-sim\siprec-sim.js --target 192.168.1.50:5060

# hold for 3 s at 5 s, 1% loss
node test\siprec-sim\siprec-sim.js --target 192.168.1.50:5060 --duration 20 --hold-at 5 --hold-for 3 --loss 1

# load: 200 calls, 10 new per second, 5 min each
node test\siprec-sim\siprec-sim.js --target 192.168.1.50:5060 --calls 200 --rate 10 --duration 300

# hoot line: run until Ctrl+C, refresh every 15 min
node test\siprec-sim\siprec-sim.js --target 192.168.1.50:5060 --duration 0 --refresh 900

# your own audio: stereo WAV, left channel = trader, right = counterparty
node test\siprec-sim\siprec-sim.js --target 192.168.1.50:5060 --audio-a call.wav#0 --audio-b call.wav#1 --talk off
```

`--help` lists every option. The exit code is 0 only if every call completed without a SIP error; `--json` prints per-call RTP counts for scripting.

## Testing without a recorder

`fake-srs.js` is a throwaway recorder: it answers SIPREC calls, validates each INVITE with the repo's `lib/payload-parser.js`, counts received/lost/out-of-order RTP per stream, and can write one WAV per stream.

`fake-srs` is a server — it keeps running and waits for calls. Start it in one terminal, then run the simulator in a second:

```powershell
# terminal 1 — waits for calls; Ctrl+C to stop
node test\siprec-sim\fake-srs.js --port 5070 --out recordings

# terminal 2
node test\siprec-sim\siprec-sim.js --target 127.0.0.1:5070 --duration 10
```

Add `--ip 127.0.0.1` to `fake-srs` to listen on localhost only (avoids the Windows Firewall prompt).

`fake-srs` writes packets back to back in sequence order and doesn't time-align across holds; the real recorder must (spec Part 2.1).

## Self-test

```powershell
node test\siprec-sim\selftest.js
```

Runs on localhost in about 15 s: checks the G.711 codec, the pcap reader, three concurrent TCP calls with hold, refresh, loss and reordering, metadata parsing, and a clean UDP call. It checks that every packet sent was received and that the recorder's loss count matches the injected drops.

## Limits

- Sends IPv4 only, from one SIP connection (as an SBC trunk would)
- Timing follows the Windows timer (~15.6 ms resolution): packets are paced against a monotonic clock and sent late rather than dropped, which adds up to ~15 ms of jitter — realistic, and a useful test of the recorder's jitter buffer. `late` in the summary counts packets more than 20 ms behind schedule.
- No DTMF events, SRTP or TLS yet
- Mediant-specific metadata extensions are not reproduced; capture a real Mediant INVITE once the lab SBC is licensed and add it as a variant
