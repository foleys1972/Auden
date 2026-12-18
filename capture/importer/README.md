# Import server

Pulls recordings and chats from cloud platforms into the recorder console. Imported items sit in the same archive as SIPREC calls, so the same rules apply to them: org-unit access, retention, legal holds, search, review, integrity checks and evidence exports.

| Platform | What is imported | How |
|---|---|---|
| **Zoom** | Cloud meeting recordings, with audio, VTT transcript and in-meeting chat. Zoom Phone call recordings. Team Chat channels and 1:1 chats. | Server-to-Server OAuth app |
| **Genesys Cloud** | Voice recordings, with each channel as its own stream. Web chat, messaging and email transcripts. | OAuth client credentials |
| **Microsoft Teams** | 1:1, group and meeting chats of monitored users. Channel messages of chosen teams. Every edit and deletion is kept. | Microsoft Graph export APIs (`getAllMessages`) |
| **Bloomberg** | Instant Bloomberg (IB) chat rooms and MSG messages, with attachments. | Daily compliance-feed XML files, optionally PGP-encrypted, collected over SFTP or dropped in a folder |

## Set up an import server

1. In the console, go to **Integrations → Recorders → Register recorder** and choose the role **Import server**. Copy the `importer.json` it shows. The token is shown only once.
2. On the import server, save it as `importer\importer.json`:
   ```json
   { "consoleUrl": "https://console.example.net", "token": "rec_…", "spoolDir": "spool", "maxParallel": 2 }
   ```
3. Run `node importer\index.js`. For production, install it as a Windows service with NSSM. It needs `ffmpeg` and `ffprobe`. It uses the copies in the repository root, or `ffmpegPath` / `ffprobePath` in `importer.json`.
4. In the console, add or open a Zoom, Genesys Cloud, Microsoft Teams or Bloomberg integration. Enter its credentials, then pick the import server on the **Import** tab. The import server picks it up within 30 seconds.
5. Map platform identities to people on the integration's **Identities** tab, for example Zoom email or Teams UPN. Unmapped internal users appear on the **Unmapped** tab.

Credentials are stored encrypted in the console. The import server fetches them over its authenticated connection and never writes them to disk.

## How it works

- **Store and forward.** Each item is downloaded and converted, then saved in the import server's spool. Only after that does the resume point move forward. An item is deleted from the spool only once the console confirms the archived hashes. A crash or console outage can cause a re-fetch, but never a gap.
- **No duplicates.** Each item carries the platform's own ID, for example `meeting:<uuid>`, `phone:<id>` or `conv:<id>:audio`. The console refuses a second copy. Before downloading large files, the importer asks the console which items it already holds.
- **Resume points live in the console.** If an import server is replaced, or an integration is moved to another one, importing carries on from the same point.
- **Audio.** Platform files such as M4A, MP4, MP3 and stereo WAV are converted to 16-bit PCM WAV streams for replay. Two-channel files are split into one stream per channel. The original file is archived unchanged next to the streams. Video is kept only when **Keep meeting video** is on.
- **Chats.** There is one record per conversation per UTC day, and one per message for Bloomberg MSG. Each delivery is archived as a write-once `chat/chat-NNNN.json` batch. Later messages are appended as new batches, so files already archived are never rewritten. Edited and deleted messages are kept as separate versions. Attachments are archived when the platform delivers the file. Teams attachments are SharePoint links, so only their names and links are archived.
- **Ownership and access.** The first internal participant mapped to a person owns the record and decides its org unit. Otherwise the record belongs to the integration's org unit. Every participant is listed, and searching for a person also finds chats and meetings they took part in.
- **Rights.** Reading chat text uses the same right as playing calls, **Play recordings and read chats**. Downloading originals and attachments uses **Download**. Both actions are audited.
- **Maintenance.** Draining the import server in the console stops new import passes. It reaches maintenance once its spool is empty. Nothing is lost while the platforms still hold the data.

## Platform set-up notes

- **Zoom.** Create a Server-to-Server OAuth app with the scopes listed in the integration settings. Meetings still processing are picked up on a later pass, because the last three days are always re-listed.
- **Genesys Cloud.** Give the OAuth client a role with `analytics:conversationDetail:view`, `recording:recording:view` and `directory:user:view`. Recordings still being prepared are retried on later passes.
- **Microsoft Teams.** `chats/getAllMessages` and `channels/getAllMessages` are protected, metered APIs. Microsoft must approve the app before they return data. Grant `Chat.Read.All`, `ChannelMessage.Read.All` and `User.Read.All` as application permissions.
- **Bloomberg.** Set the feed folder. Processed files move to its `processed` subfolder. For SFTP collection, set the SFTP host and credentials. For `.gpg` files, import the firm's private key into the import server account's GnuPG keyring and set the passphrase. The passphrase is passed to `gpg` on stdin. Message IDs are derived from room, time, sender and text, so re-delivered files never create duplicates.

The endpoint and file shapes follow each platform's published API and feed formats. **Confirm them against your own tenant and a sample Bloomberg file before go-live.**

## Lab test without real accounts

```
node test\import-sim\sim.js        # fake Zoom, Genesys and Graph on :8790, plus sample Bloomberg files
node test\import-sim\setup.js      # registers lab-importer-1, creates the four simulator integrations, writes importer\importer.json
node importer\index.js
node test\import-sim\verify.js     # checks what was archived, through the console API
```
