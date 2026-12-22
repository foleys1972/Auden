'use strict';
/**
 * System settings: typed sections with defaults, stored as JSONB rows in `settings`.
 */
const { db } = require('../db');

/** MiFID II Art. 16(7): a hard floor, not a setting — no value stored or submitted can retain recordings for less. */
const REGULATORY_MIN_DAYS = 1825;

/**
 * A test system ("console": { "testSystem": "<host name>" } in config/local.json, see server/test-system.js) may keep
 * recordings for as little as a day.
 * Set only in the server's config file, never through the web UI or API, so an administrator cannot shorten
 * retention on a live system.
 */
const testSystem = () => require('../test-system').isTestSystem();
const floorDays = () => (testSystem() ? 1 : REGULATORY_MIN_DAYS);

const DEFAULTS = {
  general: {
    siteName: 'Auden Capture',
    timezone: 'Europe/London',
    sessionHours: 8,
    oversightUrl: '', // web address of Auden Oversight: blank hides the link in the header
  },
  retention: {
    defaultDays: 1825, // 5 years — MiFID II Art. 16(7)
    minimumDays: 1825,
    defaultYears: 5, // calendar years; the live-system minimum can be raised for the applicable policy
    autoPurge: false, // when false, expired recordings are listed but only purged by an admin
  },
  export: {
    expiryDays: 7,
    requirePassword: true,
    requireApproval: false, // four-eyes: a second person with exports.approve must approve before download
    minPasswordLength: 12,
    maxRecordings: 500,
  },
  archive: {
    root: './data/archive',
    verifyOnReplay: true,
  },
  recorder: {
    sipPort: 5060,
    tcp: true,
    udp: true,
    rtpPortMin: 16384,
    rtpPortMax: 32768,
    allowedSbcAddresses: [],
    rtpTimeoutSec: 60, // close a call after this long with no audio (its BYE never arrived); 0 = off
    maxCallSec: 0,     // close calls longer than this; 0 = off
    // long calls (open speaker lines up all day) cut into recordings of this many minutes; 0 = off. Scope: 'all'
    // long calls, or 'speaker' (BT IPTrade loudspeaker calls only). Align: cut on the clock (60 = on the hour)
    splitMinutes: 0,
    splitScope: 'speaker',
    splitAlign: true,
  },
  wba: {
    missedAfterMinutes: 10, // a metadata call with no recording after this long is reported as possibly missed
  },
  security: {
    minPasswordLength: 12,
    maxFailedLogins: 5,
    lockoutMinutes: 15,
    requireMfa: false, // optional; users may enable two-step sign-in from the security page
  },
  processing: {
    // how a logger's call is archived: 'separate' (one WAV per side), 'stereo' (one WAV, TX left and RX right)
    // or 'mono' (one WAV, both sides mixed)
    archiveFormat: 'separate',
    // archive audio quality: pcm16 (lossless WAV, as recorded), g711 (the call's own codec, half the size),
    // flac (lossless, compressed) or opus (lossy, smallest)
    archiveEncoding: 'pcm16',
    opusKbps: 16,              // Opus bit rate per side
    speechDetection: true,     // check each side for speech before archiving (call quality)
    speechEngine: 'silero',    // silero (neural model, tells speech from noise and music) or energy (level-based)
    speechMinSec: 1,           // a side with less speech than this counts as silent
    transcription: 'none',     // none, or server (a transcription server pulls each side before the sides are combined)
    transcriptionCloud: false, // may Auden Oversight send call audio to a cloud transcription model (off: its local models only)
    failAfterAttempts: 5,      // after this many failed attempts a call is archived as received, unprocessed
  },
  monitoring: {
    captureLevel: 'warn',      // what nodes send to the console: warn (warnings and errors) or info (everything)
    eventRetentionDays: 30,    // node log entries kept this long
    offlineAfterSec: 30,       // a node with no heartbeat for this long raises an alert
    capacityWarnPct: 80,       // recording group usage that raises a warning / critical alert
    capacityCriticalPct: 95,
    minCoveragePct: 90,        // a recording with less of its audio than this is flagged incomplete (a quiet tail counts; hold time does not)
    lateStartSec: 3,           // audio starting later than this after a stream joins is flagged late start
    qualityWarnPct: 10,        // share of a logger's recent recordings flagged that raises a warning / critical alert
    qualityCriticalPct: 50,
    qualityMinCalls: 5,        // ... once it has recorded at least this many in the window
    lostByeWarn: 20,           // calls one logger closed by the no-audio timeout in 15 minutes
    uploadBacklogWarn: 200,    // recordings waiting in one node's upload queue
    nodeErrorsWarn: 10,        // error entries from one node in 5 minutes
    diskWarnPct: 20,           // free space left on the archive volume
    diskCriticalPct: 10,
    renotifyMinutes: 60,       // open critical alerts are sent again this often (0 = never)
  },
};

const isInt = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
const isBool = (v) => typeof v === 'boolean';
const isStr = (v, max = 500) => typeof v === 'string' && v.length <= max;
const isTimeZone = (v) => { try { new Intl.DateTimeFormat('en', { timeZone: v }); return true; } catch { return false; } };
const isIpOrCidr = (v) => typeof v === 'string'
  && /^(\d{1,3})(\.\d{1,3}){3}(\/\d{1,2})?$/.test(v)
  && v.split('/')[0].split('.').every((o) => Number(o) <= 255)
  && (!v.includes('/') || Number(v.split('/')[1]) <= 32);

/** Each validator returns a list of error strings for the merged section. */
const VALIDATORS = {
  general: (s) => [
    !isStr(s.siteName, 80) || !s.siteName.trim() ? 'siteName must be 1-80 characters' : null,
    !isStr(s.timezone, 64) || !isTimeZone(s.timezone) ? 'timezone must be an IANA name such as Europe/London or UTC' : null,
    !isInt(s.sessionHours, 1, 24) ? 'sessionHours must be 1-24' : null,
    s.oversightUrl && (!isStr(s.oversightUrl, 200) || !/^https?:\/\/[^\s/]+(\/\S*)?$/i.test(s.oversightUrl)) ? 'oversightUrl must be blank or an http(s):// address' : null,
  ],
  retention: (s) => [
    !isInt(s.minimumDays, floorDays(), 36500) ? `minimumDays must be ${floorDays()}-36500${testSystem() ? ' (test system)' : ' (5 years is the regulatory minimum)'}` : null,
    !isInt(s.defaultDays, floorDays(), 36500) ? `defaultDays must be ${floorDays()}-36500${testSystem() ? ' (test system)' : ' (5 years is the regulatory minimum)'}` : null,
    !isInt(s.defaultYears, testSystem() ? 0 : 5, 100) ? `defaultYears must be ${testSystem() ? '0' : '5'}-100 calendar years` : null,
    s.defaultDays < s.minimumDays ? 'defaultDays cannot be below minimumDays' : null,
    !isBool(s.autoPurge) ? 'autoPurge must be true/false' : null,
  ],
  export: (s) => [
    !isInt(s.expiryDays, 1, 90) ? 'expiryDays must be 1-90' : null,
    !isBool(s.requirePassword) ? 'requirePassword must be true/false' : null,
    !isBool(s.requireApproval) ? 'requireApproval must be true/false' : null,
    !isInt(s.minPasswordLength, 8, 128) ? 'minPasswordLength must be 8-128' : null,
    !isInt(s.maxRecordings, 1, 10000) ? 'maxRecordings must be 1-10000' : null,
  ],
  archive: (s) => [
    !isStr(s.root, 260) || !s.root.trim() ? 'root must be a folder path' : null,
    !isBool(s.verifyOnReplay) ? 'verifyOnReplay must be true/false' : null,
  ],
  recorder: (s) => [
    !isInt(s.sipPort, 1, 65535) ? 'sipPort must be 1-65535' : null,
    !isBool(s.tcp) || !isBool(s.udp) ? 'tcp/udp must be true/false' : null,
    !s.tcp && !s.udp ? 'enable at least one of TCP or UDP' : null,
    !isInt(s.rtpPortMin, 1024, 65534) || !isInt(s.rtpPortMax, 1025, 65535) || s.rtpPortMin >= s.rtpPortMax
      ? 'RTP port range must be 1024-65535 with min < max' : null,
    !Array.isArray(s.allowedSbcAddresses) || !s.allowedSbcAddresses.every(isIpOrCidr)
      ? 'allowedSbcAddresses must be IPv4 addresses or CIDR ranges' : null,
    s.rtpTimeoutSec !== undefined && !(s.rtpTimeoutSec === 0 || isInt(s.rtpTimeoutSec, 10, 3600)) ? 'rtpTimeoutSec must be 0 (off) or 10-3600' : null,
    s.maxCallSec !== undefined && !(s.maxCallSec === 0 || isInt(s.maxCallSec, 60, 172800)) ? 'maxCallSec must be 0 (off) or 60-172800' : null,
    s.splitMinutes !== undefined && !(s.splitMinutes === 0 || isInt(s.splitMinutes, 5, 1440)) ? 'splitMinutes must be 0 (off) or 5-1440' : null,
    s.splitScope !== undefined && !['all', 'speaker'].includes(s.splitScope) ? 'splitScope must be all or speaker' : null,
    s.splitAlign !== undefined && !isBool(s.splitAlign) ? 'splitAlign must be true/false' : null,
  ],
  wba: (s) => [
    !isInt(s.missedAfterMinutes, 1, 1440) ? 'missedAfterMinutes must be 1-1440' : null,
  ],
  processing: (s) => [
    !['separate', 'stereo', 'mono'].includes(s.archiveFormat) ? 'archiveFormat must be separate, stereo or mono' : null,
    !['pcm16', 'g711', 'flac', 'opus'].includes(s.archiveEncoding) ? 'archiveEncoding must be pcm16, g711, flac or opus' : null,
    ![12, 16, 24, 32, 48].includes(s.opusKbps) ? 'opusKbps must be 12, 16, 24, 32 or 48' : null,
    !isBool(s.speechDetection) ? 'speechDetection must be true/false' : null,
    !['silero', 'energy'].includes(s.speechEngine) ? 'speechEngine must be silero or energy' : null,
    !isInt(s.speechMinSec, 1, 60) ? 'speechMinSec must be 1-60' : null,
    !['none', 'server'].includes(s.transcription) ? 'transcription must be none or server' : null,
    !isBool(s.transcriptionCloud) ? 'transcriptionCloud must be true/false' : null,
    !isInt(s.failAfterAttempts, 1, 50) ? 'failAfterAttempts must be 1-50' : null,
  ],
  monitoring: (s) => [
    !['warn', 'info'].includes(s.captureLevel) ? 'captureLevel must be warn or info' : null,
    !isInt(s.eventRetentionDays, 1, 3650) ? 'eventRetentionDays must be 1-3650' : null,
    !isInt(s.offlineAfterSec, 10, 3600) ? 'offlineAfterSec must be 10-3600' : null,
    !isInt(s.capacityWarnPct, 1, 100) || !isInt(s.capacityCriticalPct, 1, 100) || s.capacityWarnPct > s.capacityCriticalPct ? 'capacity thresholds must be 1-100, warning not above critical' : null,
    !isInt(s.minCoveragePct, 1, 100) ? 'minCoveragePct must be 1-100' : null,
    !isInt(s.lateStartSec, 1, 300) ? 'lateStartSec must be 1-300' : null,
    !isInt(s.qualityWarnPct, 1, 100) || !isInt(s.qualityCriticalPct, 1, 100) || s.qualityWarnPct > s.qualityCriticalPct ? 'quality thresholds must be 1-100, warning not above critical' : null,
    !isInt(s.qualityMinCalls, 1, 10000) ? 'qualityMinCalls must be 1-10000' : null,
    !isInt(s.lostByeWarn, 1, 100000) ? 'lostByeWarn must be 1-100000' : null,
    !isInt(s.uploadBacklogWarn, 1, 1000000) ? 'uploadBacklogWarn must be a positive number' : null,
    !isInt(s.nodeErrorsWarn, 1, 100000) ? 'nodeErrorsWarn must be a positive number' : null,
    !isInt(s.diskWarnPct, 1, 99) || !isInt(s.diskCriticalPct, 1, 99) || s.diskCriticalPct > s.diskWarnPct ? 'disk thresholds must be 1-99, critical not above warning' : null,
    !isInt(s.renotifyMinutes, 0, 10080) ? 'renotifyMinutes must be 0-10080' : null,
  ],
  security: (s) => [
    !isInt(s.minPasswordLength, 8, 128) ? 'minPasswordLength must be 8-128' : null,
    !isInt(s.maxFailedLogins, 1, 50) ? 'maxFailedLogins must be 1-50' : null,
    !isInt(s.lockoutMinutes, 1, 1440) ? 'lockoutMinutes must be 1-1440' : null,
    typeof s.requireMfa !== 'boolean' ? 'requireMfa must be true or false' : null,
  ],
};

let cache = null;

async function all() {
  if (cache) return cache;
  const { rows } = await db().query('SELECT key, value FROM settings');
  const stored = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  cache = {};
  for (const [section, defaults] of Object.entries(DEFAULTS)) {
    cache[section] = { ...defaults, ...(stored[section] || {}) };
  }
  // a value stored before the floor was enforced (or written straight to the table) must not shorten retention
  for (const k of ['minimumDays', 'defaultDays']) {
    cache.retention[k] = Math.max(Number(cache.retention[k]) || floorDays(), floorDays());
  }
  if (!isInt(cache.retention.defaultYears, testSystem() ? 0 : 5, 100)) {
    cache = null;
    throw new Error('Stored retention defaultYears is invalid; correct the retention settings before archiving');
  }
  return cache;
}

async function get(section) {
  return (await all())[section];
}

/**
 * Validates and saves a section. Only known keys are kept.
 * @returns {{errors?: string[], value?: object, before?: object}}
 */
async function put(section, patch, userId, client = db()) {
  if (!DEFAULTS[section]) return { errors: [`unknown settings section "${section}"`] };
  const before = await get(section);
  const value = { ...before };
  for (const k of Object.keys(DEFAULTS[section])) if (k in (patch || {})) value[k] = patch[k];
  if (section === 'recorder' && Array.isArray(value.allowedSbcAddresses)) {
    value.allowedSbcAddresses = value.allowedSbcAddresses.map((a) => String(a).trim()).filter(Boolean);
  }
  const errors = VALIDATORS[section](value).filter(Boolean);
  if (errors.length) return { errors };
  await client.query(
    `INSERT INTO settings (key, value, updated_by, updated_at) VALUES ($1, $2, $3, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [section, value, userId],
  );
  cache = null;
  return { value, before };
}

module.exports = { all, get, put, DEFAULTS, REGULATORY_MIN_DAYS, testSystem, floorDays };
