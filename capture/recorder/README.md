# Recorder node

Native Windows SIPREC recorder. It receives SIPREC from the SBC (e.g. the AudioCodes Mediant), writes one WAV per participant to a local spool, and uploads finished calls to the console. **Calls are captured even when no metadata system (WBA etc.) knows about them**; the console marks them "SIPREC only" until metadata is matched.

## Set up a node

1. In the console: **Integrations → Recorders → Register recorder**. Choose the site and the SIPREC source integration (whose extension / SIP URI mappings identify people). Copy the `recorder.json` it shows: the token is displayed once.
2. On the recorder server, save it as `recorder\recorder.json` and set `advertiseIp` to the address the SBC can reach:
   ```json
   {
     "consoleUrl": "https://console.example.net",
     "token": "rec_1_…",
     "advertiseIp": "10.20.30.40"
   }
   ```
3. Run it: `node recorder\index.js` (install it as a Windows service with NSSM for production).
4. Open the firewall for SIP (TCP/UDP 5060) and the RTP range **from the SBC only**, and add a Defender exclusion for `recorder\spool`.

SIP port, TCP/UDP, RTP port range and allowed SBC addresses come from **Settings → Recorder** in the console. They're cached locally, so the recorder still starts if the console is down. Any of them can be overridden in `recorder.json` (`sipPort`, `tcp`, `udp`, `rtpPortMin`, `rtpPortMax`, `allowedSbcAddresses`, plus `sipIp`, `rtpIp`, `maxSessions`, `spoolDir`).

## Behaviour

| Situation | What happens |
|---|---|
| Call from an address not in the allowed SBC list | `403 Forbidden` (if the list is empty, any address is accepted: lab only) |
| Hold (`a=inactive`), packet loss, gaps | filled with silence from the RTP timestamp, so both streams stay time-aligned |
| Late / out-of-order packets | reordered by a 200 ms jitter buffer |
| SBC stops refreshing session timers | the recording is closed locally; the recorder never sends BYE itself |
| Console unreachable | calls wait in the spool; uploads retry with back-off; heartbeats resume when it's back |
| Recorder crash or restart mid-call | on start, interrupted calls are repaired and uploaded as "recovered" |
| Upload | each file's SHA-256 is checked by the console; the spool copy is deleted only after the console confirms the archived hashes |
| Same session uploaded twice | the console returns the existing recording; no duplicate |
| G.722, G.729 or Opus call | the WAV is the decoded audio; the encoded frames are kept as they arrived and archived with it under `original/` (with an index of where each packet sits). Upgrade the console before the loggers: an older console refuses these files |

Test without an SBC: `node test\siprec-sim\siprec-sim.js --target <recorder-ip>:5060`.

## Cisco CUCM Built-in-Bridge (BiB) recording

The recorder accepts both **SIPREC** (Mediant, CUBE) and **Cisco BiB** on the same port. For each recorded call CUCM places two SIP calls to the recorder, one per direction. The recorder pairs them by `x-refci` into one recording: **stream 1 = near end** (the recorded phone), **stream 2 = far end**. The near end's extension (`x-nearendaddr`) and phone (`x-nearenddevice`, `SEP…`) are matched against the identities on the person page. Both early offer (SDP in the INVITE) and delayed offer are supported. If only one leg arrives, the call is recorded with one stream.

In the console:
1. Integrations: a **Cisco Unified CM** integration with *Recording mode = Built-in-Bridge*, and the CUCM publisher/subscribers under **Servers**. Their IP addresses are allowed to send calls to the recorder automatically.
2. Recorders: register the recorder with that integration as its source.
3. Map extensions or devices to people (person page → Add identity).

In CUCM (check the exact menus for your version):
1. A **SIP trunk** to each recorder node (G.711 region; no MTP needed). For N+1 or load balancing put the trunks in a **route group / route list**.
2. A **route pattern** (e.g. `7999`) pointing to that route list.
3. A **recording profile** whose recording destination address is that pattern.
4. On each recorded **phone**: Built In Bridge = *On*. On each recorded **line**: Recording Option = *Automatic Call Recording Enabled*, Recording Profile = the profile above, Recording Media Source = *Phone Preferred*.

Test without a CUCM: `node test\siprec-sim\siprec-sim.js --target <recorder-ip>:5060 --cisco-bib [--delayed-offer]`.

The pairing headers (`x-refci`, `x-nearend`/`x-farend`, `x-nearendaddr`, `x-nearenddevice`, …) follow CUCM's recording behaviour; confirm them against a SIP trace from your cluster before go-live.

## Running a logger in Docker

A logger can also run as a Linux container (the console, routers and other loggers can stay native on Windows).
Recordings are not kept on the logger: each finished call is uploaded to the console's archive, and access is decided
there by org-unit rights, so a containerised logger's recordings are searchable and playable exactly like any other.

1. In the console, register the logger (Integrations → Recorders, role *logger*) in its recording group, with its
   **default org unit** set to its site — calls whose extension is not linked to a person are filed there.
2. Put `recorder.json` in `recorder/docker-data/` (ignored by git — it holds the token):
   ```json
   { "consoleUrl": "http://host.docker.internal:3040", "token": "rec_…",
     "sipIp": "0.0.0.0", "sipPort": 5096, "rtpIp": "0.0.0.0", "rtpPortMin": 47000, "rtpPortMax": 47099,
     "advertiseIp": "<the host's IP>", "spoolDir": "spool",
     "allowedSbcAddresses": ["172.16.0.0/12", "192.168.65.0/24"] }
   ```
   `advertiseIp` is the host's address (callers cannot reach the container's own). Docker's NAT makes every caller
   appear to come from the Docker gateway, hence the allowed ranges; the Recording Router still checks real sources.
3. From the repository root: `docker compose -f recorder/docker-compose.yml up -d --build`.
   The spool is `recorder/docker-data/spool` on the host, so recordings waiting for upload survive restarts.

**Docker Desktop (Windows/macOS) is for labs only.** Its port forwarding is slow to open new UDP flows: in testing,
when 4 calls started at once the first 2–3 s of each stream were lost (the recording is padded with silence, so it
looks complete). A single call was unaffected. For production run the container on a Linux host with
`network_mode: host`, or enable host networking in Docker Desktop (Settings → Resources → Network), and re-test.

## Not in this version
- Dual-node de-duplication (two active recorders for one call create two recordings)
- Flagging CUCM calls on recorded lines that have no recording (CDR files are imported and matched to recordings that exist: `server/services/cdr.js`)
- Mutual-TLS certificates instead of the bearer token
- Live audio feed to the transcription worker
