# Auden Capture

A voice and chat recording system for a bank. It records calls from SBCs (SIPREC) and from Cisco CUCM (Built-in-Bridge), and imports recordings and chats from cloud platforms. Everything is stored in one archive. The web console searches, replays and exports it, and enforces access, retention and legal holds.

## Parts

**Console** (`server/`, `web/`). An Express web server with a PostgreSQL database, and the web interface built from `web/`. It holds the archive, users, org units, retention, legal holds, the audit trail and the settings for every other part. All other parts register with it and talk to it over HTTP with a token.

**Logger nodes** (`recorder/`). Receive SIPREC or Cisco BiB calls, write one WAV file per participant to a local spool, and upload finished calls to the console. Calls are recorded even when no metadata system knows about them. See [recorder/README.md](recorder/README.md).

**Routers** (`router/`). The single SIP address that SBCs and CUCM send recordings to. For each new call a router picks a logger and passes the INVITE on. It holds no call state and carries no media. See [router/README.md](router/README.md).

**Import servers** (`importer/`). Pull recordings and chats from Zoom, Genesys Cloud, Microsoft Teams and Bloomberg into the same archive. See [importer/README.md](importer/README.md).

**Node app** (`app/`). One Windows program that runs as a logger, router or import server, with all settings made in its window. See [app/README.md](app/README.md).

## Start the console

1. Set up the database. `scripts\setup-db.ps1` writes `config/local.json`, or set `DATABASE_URL`.
2. Build the web interface: `npm run web:build`. (`npm run web:install` installs its packages first; `npm run web:dev` runs it for development.)
3. Start the console: `npm run console`. It listens on `127.0.0.1:3040` by default. Change this with `console.host` and `console.port` in `config/local.json`, or `CONSOLE_HOST` and `CONSOLE_PORT`.

Behind a TLS proxy, set `console.trustProxy` in `config/local.json` (for example `1` for one proxy) so the console sees HTTPS requests. The session cookie is marked secure for HTTPS requests. `console.secureCookies` (`true` or `false`) overrides this.

Recording search and detail show UTC, the archive-time site clock and the searching user's site clock (the nearest site in their organisation, or the console default if none has a time zone). New recordings retain the archive-time local start and end, including UTC offset; older recordings without those snapshots show times calculated from their saved time zone. The archive site is chosen using the primary person when known, otherwise the recording's site or the console default. Later identity matches do not rewrite the archive-time snapshot. Search date-range selections use the browser's local time zone.

## Retention and sign-in

On a live system, new recordings use the configured calendar-year retention period (at least five years by default); line, person, and organisation day-based overrides are raised to that floor. A leap-day anniversary falls on 1 March in a non-leap year to avoid early expiry. Retention is fixed when each recording is archived; existing recordings are not recalculated. Set a longer period in **Settings → Retention** for the applicable policy, and confirm the period with your compliance and legal advisers. This setting does not certify regulatory compliance.

Two-step sign-in is required by default on a new installation. Users set up an authenticator app at sign-in. Existing installations retain their saved security setting, so review **Settings → Security** after upgrading. Local archive hashes help detect changes but do not make a local disk immutable or tamper-proof.

## Origin

Auden Capture was originally derived from [drachtio-siprec-recording-server](https://github.com/drachtio/drachtio-siprec-recording-server) by Dave Horton (MIT licence, kept in [LICENSE.drachtio-MIT](LICENSE.drachtio-MIT)). The project as a whole is licensed under the GNU AGPL-3.0: see the [repository LICENSE](../LICENSE) and [THIRD_PARTY_NOTICES](../THIRD_PARTY_NOTICES.md).
