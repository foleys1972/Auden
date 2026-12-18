# Recording Router

The only SIP address that SBCs (the SIPREC SRS IP group) and CUCM (the recording trunk route list) are given. For each new recording session it picks a logger from the console's placement view and proxies the INVITE to it.

The router adds no Record-Route, so ACK, re-INVITE and BYE normally go straight to the logger. The router keeps volatile call notes for failover, planned moves and Cisco leg affinity; those notes are lost on restart.

If a source sends a BYE or re-INVITE to the router anyway, the router reads the logger's ID from the dialog's To-tag, which loggers issue in the form `L<logger id>-…`. It then passes the request to that logger. This works after a router restart, and on the other router.

## Shared routers and an integration's own routers

Each integration chooses its routers on its **Routers & loggers** tab (Integrations → the integration):

- **Shared routers**: for smaller sites. One pair of routers takes the calls of every integration that has no routers of its own.
- **Its own routers**: either **register a new router**, or **add an existing router**. An existing router can be a shared one, which then serves only this integration, or one that already serves another integration, which then serves both.

A router with no integrations is shared. A router with integrations is dedicated to them, and calls from any other source get `403 Forbidden`. Shared routers still accept calls from integrations that have their own routers. Moving an integration onto its own routers therefore never drops a call: re-point the PBX / SBC whenever is convenient.

An integration counts as using its own routers once one of them has connected. Until then, its page lists the shared routers and marks the new one *not installed yet*. Health, alerts and drain checks follow the routers the integration uses:

- the console raises **integration.no_router** when none of them is in service, even while other routers are up;
- it warns before a router is drained if that would leave an integration with no router.

Give each integration at least two routers, ideally one per data centre, so that either can be drained.

## Adding a router or logger

1. On the new server, install the SIPRec Node app (`siprec-node.exe`). Add a node with the role Router or Logger, and enter the console's IP address or host name. The app asks to join and shows a code.
2. In the console, go to **Integrations → Recorders → Join requests**, check the code and approve. Choose the site, plus the group for a logger, or shared/chosen integrations for a router. The app collects its token by itself. Alternatively, register the node in the console (or with the integration's *Register a new…* buttons) and paste the token into the app.
3. The node shows as online within a few seconds. A new logger takes calls straight away. For a new router, point the PBX / SBC / CUCM at the address shown on the integration's page.

## How a logger is chosen

- **Call limit per logger.** A logger's limit is the lowest of three values: the recording group's **Calls per logger** setting in Topology & maintenance, the logger's own capacity in Integrations → Recorders, and what its audio port range holds. Each call uses four ports.
- **Load.** The router adds the calls it placed since the logger's last heartbeat to the count that heartbeat reported. A burst therefore can't overshoot the limit between heartbeats.
- **Least loaded first.** The router places each new call on the logger with the lowest share of its limit in use.
- **Overflow.** If a logger answers 503 because it is full, the router places the call on the next logger and skips the full one for two seconds. Each logger also enforces its own limit, so two routers placing calls at the same moment can't overload it.

It is a **separate component from the loggers**: its own folder, image, config and service. It shares only `common/` with them, which holds SIP parsing, the console client, and the source-address and Cisco-leg helpers. It contains no media code and opens no RTP ports.

## Maintenance without losing calls

Trading lines can stay up all day, so a logger drained the plain way may never empty. When you drain a logger
in **Topology & maintenance**, leave **Move calls in progress to other loggers** ticked (scheduled maintenance
windows always tick it). The router that placed a SIPREC call can move it make-before-break:

1. A router asks the logger for the call (`INFO`, `X-Rec-Handover: prepare`). The logger answers with the call's INVITE
   and everything it knows so far (IPTrade fields, who joined). It also stops itself from ending the call with the source.
2. Another logger in the group takes the call over (`X-Rec-Takeover: …; planned=1`). The source is re-INVITEd to it.
3. About 2 s later the old logger is released (`BYE` with `X-Rec-Moved`). It closes its part where the audio
   stopped, and the source is not told. The call is archived in two linked parts (same Call-ID).

Calls move two at a time with short pauses, so new calls still come first. A source that refuses the re-INVITE
keeps recording on the old logger. The router retries 3 times over a few minutes; after that the call finishes there.
Cisco BiB calls are not moved. The logger reaches maintenance on its own once it holds no calls and its spool is empty.
**Return to service** puts it back into placement at once.

The placing router must still have its call notes and must be able to verify that the source remains routed to the
same group. Otherwise the call finishes on its original logger, which can delay maintenance. A router restart loses
those notes. To patch a router, drain it. It answers keepalives with 503, so sources can switch to another router
if configured to do so. Existing media normally goes directly to its logger, but later Cisco legs and failover
signaling can still depend on router state. Verify those paths before relying on router maintenance.

Experimental SIP source readiness gating withholds new mappings until enabled routers and relevant loggers report
readiness. Existing mappings are grandfathered, not verified; overlapping ranges, cached or downgraded routers,
direct SIP and separately sourced RTP remain limitations. Cisco delayed-offer media can be rejected after the call
is answered. Do not change or remove live sources until the complete path has been tested. Logger in-app upgrades
do not upgrade routers or the console.

**BT IPTrade turrets / TPO** (integration type *BT TradeSense SIPREC*): set the turrets' primary and secondary
recorder to two routers, and turn on `application.global.recorder.keepalive`. Then a drained or failed router is
noticed within one keepalive (5 s by default).

## Why it runs apart from the loggers

- **A logger host can be drained, patched or lost without touching the entry point.** Sources keep sending to the routers, and the routers place new calls on the remaining loggers.
- **Run two or more routers on different hosts.** SBCs and CUCM fail over between them with OPTIONS keepalives. A draining router answers 503.
- **Size and secure them separately.** Routers handle only signalling: open SIP from the SBCs and CUCM nodes to the routers. Loggers need SIP from the routers plus the RTP range.

## Run natively (Windows)

1. In the console, go to **Integrations → Recorders → Register recorder** and choose the role **Router**. Copy the token.
2. Save `router\router.json` on the router server:
   ```json
   { "consoleUrl": "https://console.example.net", "token": "rec_…", "sipIp": "0.0.0.0", "sipPort": 5060, "advertiseIp": "10.20.30.41" }
   ```
3. Run `node router\index.js`. For production, install it as a Windows service with NSSM. Open SIP (TCP/UDP 5060) from the SBCs and CUCM nodes only.

A `drain.flag` file next to `router.json` drains the router even when the console is down.

## Run in Docker (Linux host)

```
docker compose -f router/docker-compose.yml up -d --build
```

Put each router's `router.json` in `router/docker-data/<name>/` first.

**Host networking is required.** The router chooses the recording group from the caller's source address. Under bridge networking, or Docker Desktop's NAT, every caller appears as the Docker gateway. Calls would then be refused, or a Cisco BiB call could be placed in the wrong group. Docker Desktop on Windows has host networking switched off by default. Even with it on, check that the router logs the real SBC and CUCM addresses before relying on it.
