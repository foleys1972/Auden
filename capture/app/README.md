# SIPRec Node app

One Windows program for every recording server role: **logger**, **router** or **import server**. Every setting is made in the app's window. Nothing on the server needs editing by hand.

## Build

```
node scripts/build-node-app.js
```

For release packages, set `SIPREC_SIGN_REQUIRED=1` so the build fails if no signing certificate is available. In PowerShell, set it with `$env:SIPREC_SIGN_REQUIRED='1'` before running the build.

This produces `dist\SIPRec-Node\` and `dist\SIPRec-Node-<version>.zip`:

| File | What it is |
|---|---|
| `siprec-node.exe` | The settings app and all three roles, as one Node.js single executable. It embeds the Node.js version used for the build. |
| `siprec-service.exe` | The Windows service host. It is compiled with the .NET Framework `csc.exe` that ships with Windows. |
| `ffmpeg.exe`, `ffprobe.exe` | Used by import servers. |
| `upgrade-logger.ps1`, `upgrade-logger-agent.ps1` | Authenticode-signed local bootstrap and unattended logger installer. |
| `version.txt` | Release version, checked against the embedded app version by the installer. |
| `release-manifest.psd1` | Signed SHA-256 manifest covering every other file in the release package. |

The build removes Node.js's own signature from the copied `node.exe`, because packaging would break it anyway. It signs both `.exe` files and both upgrade scripts when it finds a code-signing certificate. Build with `--no-sign` to skip that step.

### Signing at home or in the lab

There's no company certificate here, so a self-signed one is used. It is trusted only on machines you choose.

1. Run this once on the build PC. It doesn't need administrator rights.

   ```
   powershell -ExecutionPolicy Bypass -File scripts\new-signing-cert.ps1
   ```

   It creates "CN=SIPRec Home Code Signing" in your user certificate store. The private key can't be exported, so signed builds must run on this PC as this user. The public part is saved to `dist\SIPRec-Home-CodeSigning.cer`.
2. Build as usual. Both `.exe` files are signed and timestamped, and the package includes the `.cer` file and `trust-signing-cert.ps1`.
3. On every machine that runs the app, including the build PC, open an administrator PowerShell in the app folder and run this:

   ```
   powershell -ExecutionPolicy Bypass -File trust-signing-cert.ps1
   ```

   This adds the certificate to Trusted Root and Trusted Publishers. Add `-Remove` to undo it.

To use a real certificate later, put it in `Cert:\CurrentUser\My` and set `SIPREC_SIGN_THUMBPRINT` to its thumbprint. Set `SIPREC_SIGN_REQUIRED=1` to make the build fail when no certificate is found. `ffmpeg.exe` and `ffprobe.exe` are third-party programs and stay unsigned.

## Use

1. Copy the folder to the server, for example `C:\Program Files\SIPRec Node`.
2. Run `siprec-node.exe`. It asks for administrator rights and opens the settings window.
3. Set up the **Console server** first, once per system. Click **Add a node** and choose **Console server**. Enter the PostgreSQL server, database, user and password. The database must exist and can be empty: the console creates its tables when it starts. Click **Test database**, then **Install and start service**, then **Open the web port**. For HTTPS, add the certificate and key (PEM). Archive stores, such as S3 Object Lock, go in an **Extra settings** JSON file. Sign in with a browser at `http(s)://<console server>:<port>`.
   For each logger, router or import server: click **Add a node**. Choose the role and a node name, and enter the console's **IP address or host name**. The app finds the console (HTTPS, then HTTP on port 3040) and asks to join. It shows a short code, such as `AX5-A6G`.
4. In the console, an admin opens **Integrations → Recorders → Join requests**, checks that the code matches, and clicks **Approve**. They choose the site, plus the recording group and capacity for a logger, or shared/chosen integrations for a router. The app collects its token by itself within a few seconds, so there is nothing to copy. A rejected request shows the reason in the app. Unapproved requests expire after 24 hours.
   Alternatively, register the node in the console and paste its token here.
5. Fill in the role settings, then click **Test connection**. The test also warns about role mismatches and loggers without a recording group.
6. Click **Install and start service**. This creates the Windows service `SIPRec-<node name>`: automatic start, restart on failure, and a clean stop.
7. For loggers and routers, click **Open ports for allowed callers**. The firewall rules allow only the addresses the console permits. For loggers and import servers, click **Exclude spool from Defender**.

Run `siprec-node.exe` again at any time to change settings, restart the service or read the log.

## Where things are

| What | Where |
|---|---|
| Settings, token, spool, logs | `%ProgramData%\SIPRec\nodes\<node name>\`. Only Administrators and SYSTEM can open it. |
| Service log | `…\logs\node.log`, rotated at 20 MB with 5 kept |
| Service | `SIPRec-<node name>`, which runs `siprec-service.exe <node name>` |

## Notes

- **One server can host several nodes**, for example two loggers on different ports. Routers still belong on their own servers. Topology & maintenance in the console warns when they share a machine with loggers.
- **Settings the console manages are left blank here.** That covers SIP port, transports, audio port range and allowed sources. Fill a field in only to override the console for this node.
- **Stopping the service closes calls in progress cleanly**, and they are kept. Before patching a server, drain the node in the console (Topology & maintenance).
- An Administrator can request a logger restart from **Topology & maintenance** while the logger is online. The console drains it, waits for calls and spool uploads to finish, then exits the node so its service manager restarts it. Offline loggers must be restarted on their host; the restarted logger remains in maintenance until returned to service.
- **Console-driven daytime logger upgrades are not yet production-ready.** An earlier isolated Windows lab upgrade reported success but subsequently rolled back. A later test routed a synthetic BT SIPREC call between lab loggers during an in-app upgrade; the call remained active through installation and the new version stayed installed for at least two minutes. Its two linked recording parts reported 99.9% and 100% coverage, and their joined timeline had no gap. This single-host, synthetic-tone test does not establish uninterrupted production recording or validate real BT hardware.
- **Source changes require care:** experimental SIP source refresh and router readiness gating are implemented but are not yet validated for production. The console keeps new source mappings pending until enabled routers report the new protocol and the relevant loggers acknowledge the address. Existing mappings are grandfathered during migration; that does not prove that the loggers actually loaded them. An offline or older enabled router prevents automatic refresh. Upgrade the console, routers and loggers in a controlled maintenance window, and verify signaling and audio before sending live traffic.
- Address matching alone cannot distinguish overlapping source ranges. A cached or downgraded router, unrecognized router address, direct SIP path, or source using a different media address can bypass or defeat the readiness assumptions. In particular, Cisco delayed-offer media is learned only after the call is answered and unauthorized audio is dropped. Keep live sources unchanged until these paths are independently verified. Do not remove a source while it has active calls: a later leg or a failover to another logger may not be recorded. IPTrade recorder-API bindings and listeners still require a restart for configuration changes.
- To test the workflow, build a newer package with the production signing certificate and `SIPREC_SIGN_REQUIRED=1`. For each existing logger, do a one-time bootstrap with the updated signed `upgrade-logger.ps1` and version-3 upgrade agent from an elevated PowerShell on the logger host. Legacy bootstrap agents cannot start new console upgrades. After the bootstrap, Administrators upload the ZIP under **Topology & maintenance → Logger software releases**, select a logger and release, and press **Upgrade**. The console permits one fleet-wide upgrade at a time and blocks it unless the remaining logger pool has at least the target logger's full call capacity and every routed source has a healthy router.
- The target logger drains first: SIPREC calls are moved where supported, while Cisco BiB calls stay on the old logger until they end. The installer is delivered only when the logger is in maintenance with no active calls and an empty spool. It verifies the ZIP hash and trusted Authenticode signatures, installs side-by-side, and reports the new app version. The logger returns to service only after that version reports healthy. A failed install or rollback leaves it in maintenance for review; do not return it to service until its status is checked.
- This workflow upgrades **logger services only**. Router, console and database upgrades remain separate maintenance procedures; logger rolling upgrades do not make a single console or database highly available. The process preserves recording by keeping eligible loggers and routers online, but it cannot upgrade through an outage of the remaining recording capacity.
- **The settings window is a local page.** It is served on `127.0.0.1` with a random key per launch, and shown in an Edge app window. The program exits when the window is closed.
- **Command line:** `siprec-node.exe run --instance <name>` runs a node in the console, and `siprec-node.exe --version` prints the version.

## Logs and alerts

- **Every node sends its warnings and errors to the console** with its heartbeats. In Settings → Monitoring the capture level can be raised to everything. If the console can't be reached, the node keeps its 2,000 most recent entries and reports how many it dropped. The full log is still written locally to `logs\node.log`.
- **Estate health in the console** brings it together: alerts, every node's state and load, call quality per logger, a node log search and a trace by Call-ID.
- **Alerts and logs can be forwarded** from Estate health → Forwarding. Alerts go by email or Microsoft Teams. Alerts, node logs and the audit log go by webhook or syslog for a SIEM, as RFC 5424 over UDP, TCP or TLS.
