'use strict';
/**
 * What each node role may do. Auden Oversight is one product: it reads archived calls and chats for review and
 * takes transcription jobs, with one token. The older "transcriber" (whisper.cpp) and "reviewer" (Auden Review)
 * roles are retired: nodes registered with them keep working, but new nodes join as "oversight".
 */
const ROLES = ['logger', 'router', 'importer', 'oversight'];
const LEGACY = ['transcriber', 'reviewer'];

const canTranscribe = (role) => role === 'oversight' || role === 'transcriber';
const canReview = (role) => role === 'oversight' || role === 'reviewer';
/** Connects out only: no SIP to probe, and offline is a warning, not a recording outage. */
const outboundOnly = (role) => role === 'importer' || role === 'oversight' || LEGACY.includes(role);
/** SQL for the roles that take transcription jobs. */
const TRANSCRIBE_SQL = "role IN ('oversight', 'transcriber')";

/**
 * A node on a retired role that no longer reports: it has been replaced by Auden Oversight, so Estate health does not
 * list it and the alert rules leave it alone. One still reporting is shown, under Auden Oversight.
 */
const retiredAndSilent = (n, online) => LEGACY.includes(n.role) && !online;

module.exports = { ROLES, LEGACY, canTranscribe, canReview, outboundOnly, retiredAndSilent, TRANSCRIBE_SQL };
