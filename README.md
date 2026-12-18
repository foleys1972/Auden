# Auden

**Voice recording and compliance oversight for trading floors and regulated voice.**

Auden is two applications that work together, plus a load tester:

| | What it does |
|---|---|
| **[Auden Capture](capture/)** | A SIPREC recording platform. Loggers receive SIPREC sessions from SBCs and trading turrets, write the audio to disk, and upload it to a central console. The console indexes, searches, replays, retains and archives every call, and checks that no call was missed. |
| **[Auden Oversight](oversight/)** | The transcription and review service. It takes calls from Capture, transcribes them with local or cloud speech models, and gives compliance teams lexicon alerts, review queues and case management. |
| **[Auden Tester](tester/)** | A SIP load and validation tester (SIPurge). It emulates extensions, trunks, turret private wires and BiB recording, to prove that every call reaches the recorder. |

Capture can run on its own. Oversight joins it as an approved node, takes transcription jobs and sends the transcripts back, so each transcript is stored with its recording.

![Auden Capture dashboard](docs/screenshots/capture/01-dashboard.png)

---

## Auden Capture

- **SIPREC recording** (RFC 7865/7866) from SBCs and turrets, with G.711, G.722 and Opus. The original RTP frames are kept, and each file is hashed when it is sealed.
- **Resilient topology.** Loggers run in pairs or alone. Routers spread SIPREC sessions across the loggers and fail over when one stops. Peers repair any gaps after an outage.
- **Search and replay.** Saved searches, columns you can choose, review across result pages, CSV export, and streamed playback, so a long call starts playing without being loaded into memory.
- **Completeness.** Checks every expected call against what was recorded and reports gaps by trader, desk and site.
- **Retention and archive.** Retention policies, legal hold, purge with audit, and archive to S3 Object Lock (WORM) stores.
- **Governance.** Roles and scoped access, two-step sign-in, a full audit log with CSV export, and estate health monitoring.
- **Integrations.** Turret, SBC, CRM and identity sources for call metadata and trader mapping.

| | |
|---|---|
| ![Search and replay](docs/screenshots/capture/02-search-and-replay.png) | ![Recording detail](docs/screenshots/capture/03-recording.png) |
| *Search and replay* | *Recording detail* |
| ![Transcript](docs/screenshots/capture/05-transcription.png) | ![Topology](docs/screenshots/capture/12-topology.png) |
| *Transcript from Oversight* | *Recording topology* |
| ![Estate health](docs/screenshots/capture/11-estate-health.png) | ![Audit log](docs/screenshots/capture/10-audit-log.png) |
| *Estate health* | *Audit log* |

**Stack:** Node.js, Express, PostgreSQL, React with Mantine (built by Vite), and a drachtio SIP server. It runs natively on Windows or in Docker.

## Auden Oversight

- **Several transcription models at once.** Set a default model and the fallbacks to try after it. Local models include Whisper, faster-whisper, whisper.cpp, WhisperX and any OpenAI-compatible server. Cloud models include OpenAI, Azure Speech, Deepgram, AssemblyAI and Google Chirp.
- **Cloud policy set in Capture.** Cloud models are used only when Capture allows them. Each transcript records which engine made it and on which node.
- **Surveillance.** Lexicons, alerts, review queues and case management.
- **LLM-assisted review** (optional) of calls that are flagged.

| | |
|---|---|
| ![Transcription models](docs/screenshots/oversight/15-transcription-models.png) | ![Lexicons](docs/screenshots/oversight/09-lexicons.png) |
| *Transcription models* | *Lexicons* |
| ![Case management](docs/screenshots/oversight/08-case-management.png) | ![System settings](docs/screenshots/oversight/13-system-settings.png) |
| *Case management* | *System settings* |

**Stack:** Python with FastAPI, SQLAlchemy and Alembic, plus a Next.js and Tailwind frontend.

## Auden Tester

A C# and .NET 8 desktop tool, built on PJSIP, for load and validation testing. It emulates SIP extensions on CUCM or FreePBX, SIP trunks to an SBC, turret private wires and BiB recording. Use it to check, at scale, that the recording estate captures every call. See [tester/README.md](tester/README.md).

---

## How they connect

```
 SBC / turret ──SIPREC──▶ Router ──▶ Logger A ┐
                                   └▶ Logger B ┴──upload──▶ Capture console (PostgreSQL)
                                                                   │  ▲
                                                 transcription jobs│  │segments + engine
                                                                   ▼  │
                                                          Auden Oversight node
```

## Quick start (lab)

Each application has its own README with full set-up steps:

- [capture/README.md](capture/README.md): console, loggers, routers, and the SIPREC simulator for testing.
- [oversight/README.md](oversight/README.md): backend, frontend, and transcription models.
- [tester/README.md](tester/README.md): building the load tester. PJSIP is not included.

In outline:

1. Start PostgreSQL and the Capture console (`cd capture && npm install && npm start`), then sign in and finish set-up.
2. Start a logger and a router. Point an SBC at the router, or use `test/siprec-sim` to send test calls.
3. Start Oversight (`cd oversight && pip install -r requirements.txt`, run the backend, then `npm run dev` in `frontend/`). Link it to Capture from its settings page, then approve the node in Capture.

The configuration files and addresses in this repository are lab examples. Change every default password and secret before you use it anywhere else.

## Status

This is a working project under active development, not a finished product. Run it in a lab and test it before you rely on it for anything.

## Licence

Copyright © 2026 Sean Foley.

Auden is free software under the **GNU Affero General Public License v3.0**. See [LICENSE](LICENSE). If you run a modified version as a network service, the AGPL requires you to offer its source code to the users of that service.

Auden Capture was originally derived from [drachtio-siprec-recording-server](https://github.com/drachtio/drachtio-siprec-recording-server) by Dave Horton, which is MIT licensed. Its notice is kept in [capture/LICENSE.drachtio-MIT](capture/LICENSE.drachtio-MIT). For this and other third-party components, see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Disclaimer

Auden is provided **as is, without warranty of any kind**. It is not legal or regulatory advice, and using it does not by itself make you compliant with any regulation. Read [DISCLAIMER.md](DISCLAIMER.md) before you use it.
