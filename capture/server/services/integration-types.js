'use strict';
/**
 * Integration catalogue: each type declares its settings (rendered as a form by the UI)
 * and the identity kinds it can map to a person. Adding a source = adding an entry here
 * plus a connector service that emits standard call events.
 */

/** Settings every cloud import shares: where to start, how often, and API base URLs (overridable for a lab simulator). */
function importCommon({ apiBase, loginBase, hint }) {
  return [
    { key: 'importFrom', label: 'Import from (date)', type: 'text', pattern: String.raw`^\d{4}-\d{2}-\d{2}$`, placeholder: '2026-01-01',
      description: 'First day to import. Leave empty to start from when the import server first picks the integration up.' },
    { key: 'pollSeconds', label: 'Check every (seconds)', type: 'number', min: 30, max: 86400, default: 300 },
    { key: 'apiBase', label: 'API base URL', type: 'text', default: apiBase || undefined, pattern: '^https?://', description: hint || 'Change only for a lab simulator or a sovereign cloud' },
    { key: 'loginBase', label: 'Login base URL', type: 'text', default: loginBase || undefined, pattern: '^https?://', description: hint || 'Change only for a lab simulator or a sovereign cloud' },
  ];
}

const TYPES = {
  bt_wba: {
    label: 'BT TradeSense WBA',
    description: 'Turret call metadata (logins, turrets, call state) over the WBA WebSocket API. Assign it to the SIPREC integration whose recordings it enriches.',
    identityKinds: [
      { key: 'login', label: 'WBA login' },
      { key: 'turret', label: 'Turret' },
      { key: 'extension', label: 'Extension' },
    ],
    pool: { label: 'WBA servers', addressLabel: 'WebSocket URL', pattern: String.raw`^wss?://[^\s]+$`, placeholder: 'wss://wba1.example.net/api', modes: ['failover'], defaultMode: 'failover' },
    fields: [
      { key: 'token', label: 'API token', type: 'secret', required: true },
      { key: 'reconnectSeconds', label: 'Reconnect delay (seconds)', type: 'number', min: 1, max: 300, default: 5 },
    ],
  },
  cisco_cucm: {
    label: 'Cisco Unified CM',
    description: 'Directory numbers, phones and users read over AXL. Audio from the phone’s Built-in-Bridge (two streams per call via the CUCM recording profile) or SIPREC from CUBE.',
    identityKinds: [
      { key: 'extension', label: 'Directory number (extension)' },
      { key: 'device', label: 'Device name (e.g. SEP001122334455)' },
      { key: 'userid', label: 'CUCM user ID' },
    ],
    pool: { label: 'CUCM cluster nodes', addressLabel: 'Host or host:port', pattern: String.raw`^[A-Za-z0-9.-]+(:\d{1,5})?$`, placeholder: 'cucm-sub1.example.net', modes: ['failover', 'round_robin'], defaultMode: 'failover' },
    fields: [
      { key: 'recordingMode', label: 'Recording mode', type: 'select', options: ['Built-in-Bridge (phone, via CUCM recording profile)', 'Gateway SIPREC (CUBE)'],
        default: 'Built-in-Bridge (phone, via CUCM recording profile)',
        description: 'Built-in-Bridge: CUCM sends two calls per recorded call (near end + far end) to the recorder. The CUCM nodes listed under Servers are allowed to send them.' },
      { key: 'port', label: 'Default AXL port', type: 'number', min: 1, max: 65535, default: 8443, description: 'Used for nodes listed without a port' },
      { key: 'axlVersion', label: 'AXL schema version', type: 'select', options: ['12.5', '14.0', '15.0'], default: '14.0' },
      { key: 'username', label: 'AXL username', type: 'text', required: true },
      { key: 'password', label: 'AXL password', type: 'secret', required: true },
      { key: 'recordingProfile', label: 'Recording profile name', type: 'text', placeholder: 'SIPREC-to-recorder' },
      { key: 'verifyTls', label: 'Verify TLS certificate', type: 'bool', default: true },
      { key: 'cdrEnabled', label: 'Import CDR', type: 'bool', default: false,
        description: 'Read CUCM call detail records and match them to recordings: direction, who placed the call, both parties, transfers, ending cause, and CDR custom fields' },
      { key: 'cdrFolder', label: 'CDR folder', type: 'text', placeholder: 'D:\\SIPRec\\cdr\\nyc',
        description: 'Where CUCM\'s CDR Repository Manager delivers CDR files (as its billing server, e.g. through an SFTP server on this host). Read every 15 s' },
      { key: 'cdrAfter', label: 'After reading a CDR file', type: 'select', options: ['Move to the processed folder', 'Delete'], default: 'Move to the processed folder' },
    ],
  },
  ms_teams: {
    label: 'Microsoft Teams',
    description: 'Teams compliance recording through a certified recording bot, and Teams chat (1:1, group and channel messages) imported through Microsoft Graph by an import server. Identities are Entra ID users.',
    identityKinds: [
      { key: 'upn', label: 'User principal name' },
      { key: 'objectId', label: 'Entra object ID' },
      { key: 'phone', label: 'Phone number (E.164)' },
    ],
    pool: null, // cloud service: no servers to list
    importer: { streams: ['chat'], enabledBy: 'importChats' },
    fields: [
      { key: 'tenantId', label: 'Tenant ID', type: 'text', required: true },
      { key: 'clientId', label: 'App (client) ID', type: 'text', required: true },
      { key: 'clientSecret', label: 'Client secret', type: 'secret', required: true },
      { key: 'botEndpoint', label: 'Recording bot endpoint', type: 'text', pattern: '^https://' },
      { key: 'importChats', label: 'Import Teams chat', type: 'bool', default: false,
        description: 'Uses the Graph export APIs (chats/getAllMessages, channels/getAllMessages). They are protected, metered APIs: request access from Microsoft and grant Chat.Read.All, ChannelMessage.Read.All and User.Read.All (application).' },
      { key: 'monitoredUsers', label: 'Users to capture', type: 'tags', default: [],
        description: 'User principal names. Leave empty to capture everyone mapped to a person on this integration (UPN or object ID).' },
      { key: 'channelTeams', label: 'Teams whose channels are captured', type: 'tags', default: [], description: 'Team (group) IDs. Leave empty for no channel capture.' },
      ...importCommon({ apiBase: 'https://graph.microsoft.com/v1.0', loginBase: 'https://login.microsoftonline.com' }),
    ],
  },
  zoom: {
    label: 'Zoom',
    description: 'Imports Zoom cloud meeting recordings (audio, transcript, in-meeting chat), Zoom Phone call recordings and Zoom Team Chat through a Server-to-Server OAuth app. Runs on an import server.',
    identityKinds: [
      { key: 'email', label: 'Zoom user email' },
      { key: 'userId', label: 'Zoom user ID' },
      { key: 'extension', label: 'Zoom Phone extension' },
      { key: 'phone', label: 'Phone number (E.164)' },
    ],
    pool: null,
    importer: { streams: ['meetings', 'phone', 'chat'] },
    fields: [
      { key: 'accountId', label: 'Account ID', type: 'text', required: true },
      { key: 'clientId', label: 'Client ID', type: 'text', required: true },
      { key: 'clientSecret', label: 'Client secret', type: 'secret', required: true },
      { key: 'importMeetings', label: 'Import meeting cloud recordings', type: 'bool', default: true, description: 'Scopes: cloud_recording:read:list_user_recordings:admin, user:read:list_users:admin' },
      { key: 'importPhone', label: 'Import Zoom Phone call recordings', type: 'bool', default: true, description: 'Scope: phone:read:list_call_recordings:admin' },
      { key: 'importChat', label: 'Import Team Chat', type: 'bool', default: true, description: 'Scopes: team_chat:read:list_user_sessions:admin, team_chat:read:list_user_messages:admin' },
      { key: 'keepVideo', label: 'Keep meeting video', type: 'bool', default: false, description: 'Off: only the audio is archived (much smaller). On: the MP4 is archived as well.' },
      { key: 'users', label: 'Users to capture', type: 'tags', default: [], description: 'Zoom user emails. Leave empty for every active user on the account.' },
      ...importCommon({ apiBase: 'https://api.zoom.us/v2', loginBase: 'https://zoom.us' }),
    ],
  },
  genesys_cloud: {
    label: 'Genesys Cloud',
    description: 'Imports Genesys Cloud contact-centre recordings: voice calls and digital conversations (web chat, messaging, email). Uses an OAuth client-credentials client. Runs on an import server.',
    identityKinds: [
      { key: 'userId', label: 'Genesys user ID' },
      { key: 'email', label: 'Genesys user email' },
      { key: 'phone', label: 'Phone number (E.164)' },
    ],
    pool: null,
    importer: { streams: ['conversations'] },
    fields: [
      { key: 'region', label: 'Region', type: 'select', default: 'mypurecloud.ie',
        options: ['mypurecloud.com', 'usw2.pure.cloud', 'use2.us-gov-pure.cloud', 'cac1.pure.cloud', 'mypurecloud.ie', 'euw2.pure.cloud', 'mypurecloud.de', 'euc2.pure.cloud', 'aps1.pure.cloud', 'apne2.pure.cloud', 'apne3.pure.cloud', 'mypurecloud.jp', 'mypurecloud.com.au', 'sae1.pure.cloud', 'mec1.pure.cloud'] },
      { key: 'clientId', label: 'OAuth client ID', type: 'text', required: true },
      { key: 'clientSecret', label: 'OAuth client secret', type: 'secret', required: true, description: 'The client role needs analytics:conversationDetail:view, recording:recording:view and directory:user:view.' },
      { key: 'importVoice', label: 'Import voice recordings', type: 'bool', default: true },
      { key: 'importDigital', label: 'Import chat, messaging and email', type: 'bool', default: true },
      { key: 'queues', label: 'Queues to capture', type: 'tags', default: [], description: 'Queue IDs. Leave empty for every conversation.' },
      ...importCommon({ apiBase: '', loginBase: '', hint: 'Leave blank to use the region (https://api.<region>, https://login.<region>)' }),
    ],
  },
  bloomberg: {
    label: 'Bloomberg',
    description: 'Imports Instant Bloomberg (IB) chat and Bloomberg MSG messages from the Bloomberg compliance feed: daily XML files, optionally PGP-encrypted, collected by SFTP or dropped in a folder. Runs on an import server.',
    identityKinds: [
      { key: 'login', label: 'Bloomberg login name' },
      { key: 'uuid', label: 'Bloomberg UUID' },
      { key: 'email', label: 'Corporate email address' },
    ],
    pool: null,
    importer: { streams: ['files'] },
    fields: [
      { key: 'firmNumber', label: 'Bloomberg firm number', type: 'text', description: 'Optional. Participants with this firm number are marked internal.' },
      { key: 'dropFolder', label: 'Feed folder on the import server', type: 'text', required: true, placeholder: 'D:\\bloomberg\\feed',
        description: 'Feed files (f<firm>.ib.<date>.xml, f<firm>.msg.<date>.xml, optionally .gpg, plus .att.<date>.tar.gz attachments) are read from here. Processed files move to its "processed" subfolder.' },
      { key: 'sftpHost', label: 'SFTP host', type: 'text', placeholder: 'sftp.bloomberg.com', description: 'Optional. When set, new files are downloaded into the feed folder first.' },
      { key: 'sftpPort', label: 'SFTP port', type: 'number', min: 1, max: 65535, default: 22 },
      { key: 'sftpUser', label: 'SFTP user', type: 'text' },
      { key: 'sftpPassword', label: 'SFTP password', type: 'secret' },
      { key: 'sftpRemoteDir', label: 'SFTP folder', type: 'text', default: '/' },
      { key: 'gpgPassphrase', label: 'PGP key passphrase', type: 'secret', description: 'For .gpg files. The private key must be in the import server account’s GnuPG keyring.' },
      { key: 'gpgPath', label: 'gpg executable', type: 'text', default: 'gpg' },
      { key: 'importIB', label: 'Import IB chat', type: 'bool', default: true },
      { key: 'importMSG', label: 'Import MSG messages', type: 'bool', default: true },
      { key: 'pollSeconds', label: 'Check every (seconds)', type: 'number', min: 30, max: 86400, default: 600 },
    ],
  },
  ipc_unigy: {
    label: 'IPC Unigy',
    description: 'IPC turret metadata (users, turrets, lines).',
    identityKinds: [
      { key: 'login', label: 'Unigy user login' },
      { key: 'turret', label: 'Turret' },
      { key: 'extension', label: 'Extension' },
    ],
    pool: { label: 'Unigy servers', addressLabel: 'Host or host:port', pattern: String.raw`^[A-Za-z0-9.-]+(:\d{1,5})?$`, placeholder: 'unigy1.example.net', modes: ['failover', 'round_robin'], defaultMode: 'failover' },
    fields: [
      { key: 'apiUser', label: 'API user', type: 'text', required: true },
      { key: 'apiPassword', label: 'API password', type: 'secret', required: true },
    ],
  },
  speakerbus: {
    label: 'Speakerbus',
    description: 'Speakerbus turret metadata.',
    identityKinds: [
      { key: 'login', label: 'User login' },
      { key: 'turret', label: 'Turret' },
      { key: 'line', label: 'Line / channel' },
    ],
    pool: { label: 'Speakerbus servers', addressLabel: 'Host or host:port', pattern: String.raw`^[A-Za-z0-9.-]+(:\d{1,5})?$`, placeholder: 'sb1.example.net', modes: ['failover', 'round_robin'], defaultMode: 'failover' },
    fields: [
      { key: 'apiKey', label: 'API key', type: 'secret', required: true },
    ],
  },
  mobile: {
    label: 'Mobile recording',
    description: 'Mobile voice/SMS capture from a carrier or app-based provider.',
    identityKinds: [{ key: 'phone', label: 'Mobile number (E.164)' }],
    pool: null,
    fields: [
      { key: 'provider', label: 'Provider', type: 'select', options: ['Carrier network', 'App-based', 'Other'], default: 'Carrier network' },
      { key: 'apiUrl', label: 'Provider API URL', type: 'text', required: true, pattern: '^https://' },
      { key: 'apiKey', label: 'API key', type: 'secret', required: true },
    ],
  },
  bt_vrcommand: {
    label: 'BT IPTrade recorder API (VRCOMMAND)',
    description: 'IPTrade turrets and TPO recorded over the recorder control session (FID-REC-GEN-01 2.22), not SIPREC. '
      + 'Point each turret at the recording routers (vrc://router:2068, then the router in the other data centre). '
      + 'A router answers the control session and forwards it to a logger at its own site that is in service. The logger returns its own audio ports, and the turret copies RTP there. '
      + 'Separated mode is two streams; mixed mode is one. Direction 2 is an internal call. '
      + 'The second router is the turret\'s reserve: it receives the same commands with MODE passive, and the audio only if the first router\'s session closes. '
      + 'Put this integration in a recording group. Loggers at a site belong to the router at that site. The turret itself is maintained on the BT system.',
    identityKinds: [
      { key: 'login', label: 'Turret user (UserID / login)' },
      { key: 'turret', label: 'Turret (TurretID)' },
      { key: 'extension', label: 'Line / extension' },
      { key: 'sipUri', label: 'SIP URI' },
      { key: 'phone', label: 'Phone number (E.164)' },
    ],
    pool: { label: 'Turrets and TPO servers opening the control session', addressLabel: 'IPv4 address or CIDR', pattern: String.raw`^(\d{1,3}\.){3}\d{1,3}(/\d{1,2})?$`, placeholder: '10.20.0.0/22', modes: ['all_active'], defaultMode: 'all_active' },
    fields: [
      { key: 'listenPort', label: 'Control port', type: 'number', min: 1, max: 65535, default: 2068,
        description: 'TCP port the routers and the loggers answer. The turret profile is vrc://<router address>:<this port>.' },
      { key: 'keepAliveMs', label: 'Keep-alive interval (ms)', type: 'number', min: 0, max: 60000, default: 0,
        description: '0 leaves keep-alive off, which is the turret default. Otherwise the logger sends a keep-alive at this interval (minimum 500 ms) and answers the turret\'s. Turn on application.global.recorder.keepalive on the turrets.' },
      { key: 'maxStations', label: 'Maximum stations', type: 'number', min: 1, max: 5000, default: 200,
        description: 'Dealer boards connected to one logger at once. A further Hello is refused.' },
      { key: 'maxCalls', label: 'Maximum channels per station', type: 'number', min: 1, max: 64, default: 32,
        description: 'Channels a Hello may open. A Profile-EK turret records 28 calls at once. The sizing table in the specification is unfinished, so raise this only if a turret Hello is refused for too many channels.' },
      { key: 'notes', label: 'Notes', type: 'text' },
    ],
  },
  bt_siprec: {
    label: 'BT TradeSense SIPREC (IPTrade turrets and TPO)',
    description: 'BT IPTrade turrets and the TPO recording over SIPREC (FID SIPRec API 2.14). Every IPTrade field is kept and searchable: '
      + 'logged-in user, turret, call id, call type (DDI, private wire, intercom), device (handset, speaker), slot, talk state, direction, call state, bridge and CTI-only. '
      + 'Separated mode (two streams per call) and mixed mode (one stream, several calls) are both recorded. '
      + 'Point the turrets\' primary and secondary recorder at two Recording Routers and turn on the keep-alive (application.global.recorder.keepalive).',
    identityKinds: [
      { key: 'login', label: 'Turret user (UserID / login)' },
      { key: 'turret', label: 'Turret (TurretID)' },
      { key: 'extension', label: 'Line / extension' },
      { key: 'sipUri', label: 'SIP URI' },
      { key: 'phone', label: 'Phone number (E.164)' },
    ],
    pool: { label: 'Turrets and TPO servers sending SIPREC', addressLabel: 'IPv4 address or CIDR', pattern: String.raw`^(\d{1,3}\.){3}\d{1,3}(/\d{1,2})?$`, placeholder: '10.20.0.0/22', modes: ['all_active'], defaultMode: 'all_active' },
    fields: [
      { key: 'recordingMode', label: 'Recording mode on the turrets', type: 'select',
        options: ['Separated (two streams per call)', 'Mixed (one stream per recording channel)', 'Mixed over TPO — record all on one channel', 'Mixed over TPO — record by DDI slot'],
        default: 'Separated (two streams per call)',
        description: 'For information and checks: the logger reads the mode from each call (one stream = mixed).' },
      { key: 'turretVersion', label: 'Turret / TPO software version', type: 'text', placeholder: '9.5.11',
        description: 'Fields such as Slot, CallRef, TalkState, Suid and CallState need 9.3.15 / 9.4.8 / 9.5.4 or later and their options turned on.' },
      { key: 'notes', label: 'Notes', type: 'text' },
    ],
  },
  sip: {
    label: 'Generic SIPREC source',
    description: 'Any SBC or PBX sending SIPREC; identities come from the SIPREC participant metadata.',
    identityKinds: [
      { key: 'extension', label: 'Extension' },
      { key: 'sipUri', label: 'SIP URI' },
      { key: 'phone', label: 'Phone number (E.164)' },
    ],
    pool: { label: 'PBXs and SBCs sending SIPREC', addressLabel: 'IPv4 address or CIDR', pattern: String.raw`^(\d{1,3}\.){3}\d{1,3}(/\d{1,2})?$`, placeholder: '192.168.1.244', modes: ['all_active'], defaultMode: 'all_active' },
    fields: [
      { key: 'notes', label: 'Notes', type: 'text' },
    ],
  },
};

/** Comparable form of an identity value, so "+44 20 7946 0000" and "+442079460000" match. */
function normalize(kind, value) {
  const v = String(value || '').trim();
  if (kind === 'phone') return v.startsWith('+') ? `+${v.replace(/\D/g, '')}` : v.replace(/\D/g, '');
  if (kind === 'sipUri') return v.toLowerCase().replace(/^sips?:/, '');
  return v.toLowerCase();
}

/** Validates settings for a type. Secrets: required on create; on update empty = keep current. */
function validate(type, config, secrets, { creating, secretsSet = {} }) {
  const t = TYPES[type];
  if (!t) return { errors: [`unknown integration type "${type}"`] };
  const errors = [];
  const cleanConfig = {};
  const cleanSecrets = {};
  for (const f of t.fields) {
    if (f.type === 'secret') {
      const v = secrets && typeof secrets[f.key] === 'string' ? secrets[f.key] : '';
      if (v) cleanSecrets[f.key] = v;
      else if (f.required && (creating || !secretsSet[f.key])) errors.push(`${f.label} is required`);
      continue;
    }
    let v = config ? config[f.key] : undefined;
    if (v === undefined || v === null || v === '') v = f.default;
    if (v === undefined || v === null || v === '') {
      if (f.required) errors.push(`${f.label} is required`);
      continue;
    }
    if (f.type === 'number') {
      v = Number(v);
      if (!Number.isFinite(v) || (f.min != null && v < f.min) || (f.max != null && v > f.max)) { errors.push(`${f.label} must be ${f.min}-${f.max}`); continue; }
    } else if (f.type === 'bool') {
      v = !!v;
    } else if (f.type === 'select') {
      if (!f.options.includes(v)) { errors.push(`${f.label} must be one of ${f.options.join(', ')}`); continue; }
    } else if (f.type === 'tags') {
      if (!Array.isArray(v)) { errors.push(`${f.label} must be a list`); continue; }
      v = v.map((x) => String(x).trim()).filter(Boolean);
    } else {
      v = String(v).trim();
      if (v.length > 500) { errors.push(`${f.label} is too long`); continue; }
      if (f.pattern && !new RegExp(f.pattern, 'i').test(v)) { errors.push(`${f.label} is not valid${f.placeholder ? ` (e.g. ${f.placeholder})` : ''}`); continue; }
    }
    cleanConfig[f.key] = v;
  }
  return errors.length ? { errors } : { config: cleanConfig, secrets: cleanSecrets };
}

const MODES = {
  failover: 'Failover — use the highest-priority healthy server, move to the next if it fails',
  round_robin: 'Round robin — spread requests across all healthy servers',
  all_active: 'All active — every server is a live source at the same time',
  none: 'No servers (cloud service)',
};

/** Validates one pool member's address for a type. */
function validateEndpoint(type, address) {
  const pool = TYPES[type] && TYPES[type].pool;
  if (!pool) return 'This integration type has no server pool';
  const a = String(address || '').trim();
  if (!a) return `${pool.addressLabel} is required`;
  if (!new RegExp(pool.pattern, 'i').test(a)) return `${pool.addressLabel} is not valid (e.g. ${pool.placeholder})`;
  return null;
}

const kindsOf = (type) => (TYPES[type] ? TYPES[type].identityKinds.map((k) => k.key) : []);

/** Catalogue as sent to the UI. */
const catalogue = () => Object.entries(TYPES).map(([key, t]) => ({ key, ...t }));

/** Types an import server can pull, and whether this integration's settings turn importing on. */
const importable = (type) => !!(TYPES[type] && TYPES[type].importer);
function importEnabled(type, config) {
  const imp = TYPES[type] && TYPES[type].importer;
  if (!imp) return false;
  return imp.enabledBy ? !!(config && config[imp.enabledBy]) : true;
}

/** Integrations whose sources send SIPREC to the routers, and those plus Cisco BiB and the IPTrade recorder API. */
const SIPREC_TYPES = ['sip', 'bt_siprec'];
const DIRECT_TYPES = ['bt_vrcommand']; // audio goes to the logger; the control session is forwarded by a router, not placed as SIP
const RECORDING_TYPES = [...SIPREC_TYPES, 'cisco_cucm', ...DIRECT_TYPES];
const isSiprec = (type) => SIPREC_TYPES.includes(type);
const isRecordingSource = (type) => RECORDING_TYPES.includes(type);
/** True when routers place this source's calls. The IPTrade recorder API does not. */
const viaRouter = (type) => isRecordingSource(type) && !DIRECT_TYPES.includes(type);

module.exports = { TYPES, MODES, normalize, validate, validateEndpoint, kindsOf, catalogue, importable, importEnabled,
  SIPREC_TYPES, DIRECT_TYPES, RECORDING_TYPES, isSiprec, isRecordingSource, viaRouter };
