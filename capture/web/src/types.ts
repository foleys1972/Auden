
export interface Session {
  expiresAt: number;
  user: {
    id: number; username: string; displayName: string; email: string | null;
    orgUnitId: number; orgPath: string[]; mustChangePassword: boolean;
    /** two-step sign-in: on for this user; required by the firm and not yet set up */
    mfaEnabled: boolean; mfaRequired: boolean;
  };
  grants: { role: string; orgUnit: string }[];
  permissions: string[];
  site: { name: string; timezone: string; oversightUrl?: string | null };
  viewerTimeZone?: { zone: string; source: 'site' | 'console-default'; siteName: string | null };
}

export interface OrgUnit {
  id: number; parent_id: number | null; type: 'firm' | 'region' | 'site' | 'desk' | 'team'; name: string;
  description: string | null; retention_days: number | null; effective_retention_days: number; retention_source: string;
  time_zone?: string | null; archive_folder?: string | null;
  traders: number; lines: number; users: number; recordings: number; can_manage: boolean;
}

export interface Trader {
  id: number; org_unit_id: number; org_unit_name: string; login: string; display_name: string;
  turret: string | null; extension: string | null; active: boolean; recordings: number;
  left_at: string | null; left_reason: string | null; retired_by_name?: string | null;
  site_unit_id?: number | null; retention_days?: number | null;
  site?: { id: number; name: string; folder: string; timeZone: string; timeZoneFrom: string } | null;
  effective_retention?: { days: number; source: string }; archive_folder?: string | null;
}

export type LineType = 'hoot' | 'ard' | 'mrd' | 'dial';
export interface Line {
  id: number; org_unit_id: number; org_unit_name: string; name: string; type: LineType;
  local_extension: string | null; remote_extension: string | null; turret: string | null; counterparty: string | null;
  description: string | null; retention_days: number | null; enabled: boolean; recordings: number;
}

export interface RecordingRow {
  id: number; uuid: string; start_time: string; end_time: string | null; duration_ms: number | null;
  direction: string; local_party: string | null; remote_party: string | null; counterparty: string | null;
  cli?: string | null; dialled?: string | null;
  /** BT IPTrade turret recordings: the logged-in user, the turret and the call types in the recording */
  bt_user?: string | null; bt_turret?: string | null; bt_call_types?: string | null;
  /** a call moved between loggers is one row: how many parts it was archived in (times and duration are the whole call's) */
  parts?: number;
  call_ref: string | null; status: 'recording' | 'archived' | 'purged' | 'error'; retention_until: string;
  integrity_status: 'unverified' | 'ok' | 'failed'; line_id: number | null; line_name: string | null; line_type: LineType | null;
  trader_id: number | null; trader_name: string | null; org_unit_id: number; org_unit_name: string; active_holds: number;
  time_zone?: string | null; site_unit_id?: number | null; recorded_local_start?: string | null; recorded_local_end?: string | null;
  recorder_id?: number | null; recorder_name?: string | null; integration_id?: number | null; integration_name?: string | null;
  /** the router(s) the call came through; null when it was sent straight to a logger */
  router_name?: string | null;
  reviewed_by_me: boolean;
  metadata_status: 'siprec_only' | 'enriched' | 'source';
  media_type: 'voice' | 'video' | 'chat'; channel: string | null; subject: string | null; message_count?: number;
  quality_flag?: 'ok' | 'incomplete' | 'late_start' | 'no_audio' | null; end_reason?: string | null;
  /** why the audio flag was raised, and how the recording closed, in plain language */
  quality_reason?: string | null; end_reason_text?: string | null; speech_reason?: string | null;
  speech_flag?: 'speech' | 'one_way' | 'no_speech' | null; archive_format?: 'separate' | 'stereo' | 'mono' | null;
  call_meta?: (Record<string, unknown> & { notAvailable?: Record<string, string> }) | null;
  custom_fields?: Record<string, string>;
  segments?: { id: number; uuid: string; start_time: string; end_time: string; duration_ms: number; end_reason: string | null; segment: string | null }[];
  /** a long call cut into recordings of a set length: this part's number and the recordings before and after it */
  split?: { part: number; every: number | null; prev: { id: number; start_time: string; duration_ms: number } | null; next: { id: number; start_time: string; duration_ms: number } | null } | null;
  /** a call moved between loggers: all its parts as one call (replay, download and export join them) */
  call?: {
    group: string; hidden: number; startTime: string; endTime: string; durationMs: number;
    parts: { id: number; uuid: string; index: number; offsetMs: number; start_time: string; end_time: string; duration_ms: number; end_reason: string | null; segment: string | null; recorder_name: string | null; status: string }[];
    transcript: RecordingDetail['transcript'];
  } | null;
  custom_fields_list?: { key: string; label: string; value: string; from: string | null }[];
  quality?: { flag: string; coveragePct: number; lateStartMs: number; heldMs: number; endReason: string | null;
    streams: { label: string; codec?: string | null; received: number; expected: number; coveragePct: number; lost: number; rejected: number; joinMs: number; lateStartMs: number | null }[];
    speech?: { flag: 'speech' | 'one_way' | 'no_speech'; engine?: 'silero' | 'energy'; note?: string; conversation?: { silencePct: number | null; crosstalkPct: number | null; longestSilenceSec: number | null }; streams: { label: string; role: string; speech: boolean; speechMs: number; speechPct: number; toneMs: number; speechLevelDb: number | null; clippingPct: number; levelWarning: string | null }[] } } | null;
  can: { replay: boolean; export: boolean; hold: boolean };
  snippet?: string | null;
  /** where the matching words were found: a call's transcript or a chat's messages */
  snippet_source?: 'transcript' | 'chat';
}

export interface RecordingDetail extends RecordingRow {
  sip_call_id: string | null; retention_days: number; integration_name: string | null; trader_match: string | null; recorder_name: string | null; router_name?: string | null; router_hops?: string[]; archive_key: string; archive_bytes: number; manifest_sha256: string;
  archived_at: string; purged_at: string | null; integrity_checked_at: string | null; notes: string | null;
  transcript_engine?: { id?: string | null; name?: string | null; provider?: string | null; model?: string | null; location?: 'local' | 'cloud'; node?: string | null } | null;
  trader_login: string | null; org_path: string[];
  streams: { id: number; label: string; role: string; participant_aor: string | null; participant_name: string | null; size_bytes: number; duration_ms: number; sha256: string; sample_rate: number; codec?: string | null; file_key?: string }[];
  archive_root?: string | null; manifest_key?: string; site_name?: string | null;
  transcript: { stream_label: string | null; speaker: string | null; start_ms: number; end_ms: number; text: string; confidence: number | null }[];
  holds: { id: number; name: string; case_ref: string | null; status: string; created_at: string; added_at: string }[];
  reviews: { user_id: number; reviewed_at: string; username: string; display_name: string }[];
  enrichments: { match_rule: string; created_at: string; before: Record<string, unknown>; after: Record<string, unknown>; integration_name: string | null;
    call_ref: string | null; login: string | null; turret: string | null; local_extension: string | null; remote_extension: string | null;
    direction: string | null; states: { at: string; state: string }[] | null }[];
  /** what the current user may do with this recording (rights are per org unit) */
  permissions: string[];
  source_ref: string | null;
  files: ArchivedFile[];
  participants: Participant[];
  messages: ChatMessage[];
  messages_hidden?: boolean;
}

export interface ArchivedFile { id: number; label: string; kind: 'original' | 'chat' | 'attachment'; file_name: string | null; content_type: string | null; size_bytes: number; sha256: string }
export interface Participant { kind: string; value: string; display_name: string | null; internal: boolean | null; trader_id: number | null; trader_name: string | null }
export interface ChatMessage {
  id: number; source_msg_id: string; revision: string; sent_at: string; sender_kind: string | null; sender_value: string | null; sender_name: string | null;
  body: string; body_format: 'text' | 'html'; event: 'message' | 'edited' | 'deleted' | 'joined' | 'left' | 'system' | 'attachment';
  attachments: { name: string; size: number | null; label: string | null; url?: string | null }[]; reply_to: string | null; batch_label: string;
}

export interface HoldScope { type: 'recordings' | 'trader' | 'line' | 'org_unit'; ids: number[]; from: string | null; to: string | null }
export interface Hold {
  id: number; name: string; case_ref: string | null; reason: string; scope: HoldScope; status: 'active' | 'released';
  created_by_name: string; created_at: string; released_by_name: string | null; released_at: string | null;
  release_reason: string | null; items: number;
}

export interface ExportRow {
  id: number; uuid: string; reason: string; status: 'pending' | 'building' | 'ready' | 'failed' | 'expired';
  recordings: number; include_transcripts: boolean; encrypted: boolean; size_bytes: number | null; sha256: string | null;
  error: string | null; created_at: string; completed_at: string | null; expires_at: string | null;
  download_count: number; requested_by: number; requested_by_name: string;
  approval_status: 'not_required' | 'pending' | 'approved' | 'rejected'; decided_by_name: string | null;
  decided_at: string | null; decision_note: string | null;
  can_approve: boolean; can_download: boolean; can_delete: boolean;
}

export interface AuditEntry {
  id: number; at: string; user_id: number | null; username: string; ip: string | null; action: string;
  target_type: string | null; target_id: string | null; details: Record<string, unknown>; hash: string;
}

export interface Grant { id?: number; roleId: number; role?: string; orgUnitId: number; orgUnit?: string; editable?: boolean }

export interface UserRow {
  id: number; username: string; display_name: string; email: string | null; org_unit_id: number;
  org_unit_name: string; active: boolean; must_change_password: boolean; last_login_at: string | null;
  locked_until: string | null; totp_enabled: boolean; created_at: string; grants: Grant[];
}

export interface RoleRow { id: number; name: string; description: string | null; permissions: string[]; builtin: boolean; grants: number }
export interface PermissionDef { key: string; group: string; label: string; scoped: boolean }

export interface IntegrationField {
  key: string; label: string; type: 'text' | 'number' | 'bool' | 'select' | 'secret' | 'tags';
  required?: boolean; default?: unknown; min?: number; max?: number; options?: string[]; placeholder?: string; description?: string; pattern?: string;
}
export interface IntegrationType {
  key: string; label: string; description: string;
  identityKinds: { key: string; label: string }[];
  fields: IntegrationField[];
  pool: null | { label: string; addressLabel: string; placeholder: string; modes: string[]; defaultMode: string };
  importer?: { streams: string[]; enabledBy?: string };
}
export interface Endpoint {
  id: number; integration_id: number; name: string; address: string; priority: number; enabled: boolean;
  mode?: 'active' | 'maintenance'; mode_reason?: string | null;
  status: 'unknown' | 'up' | 'down' | 'degraded'; status_detail: string | null; last_seen_at: string | null;
}
export interface Integration {
  id: number; type: string; name: string; org_unit_id: number; org_unit_name: string; enabled: boolean;
  pool_mode: string; config: Record<string, unknown>; secretsSet: Record<string, boolean>; endpoints: Endpoint[];
  health: { state: 'disabled' | 'unknown' | 'up' | 'degraded' | 'down' | 'error'; label: string };
  identities?: number; unmapped?: number; created_at: string; updated_at: string;
  importer_id?: number | null; importer_name?: string | null; imported?: number; last_seen_at?: string | null;
  /** WBA only: the SIPREC integration whose recordings this feed enriches. */
  metadata_for_id?: number | null; metadata_for_name?: string | null;
  /** SIPREC only: WBA feeds assigned to this integration, by name. */
  metadata_from?: string | null;
  /** recording sources only: routers that take its calls (dedicated to it, or shared) */
  routers?: { id: number; name: string; mode: string; enabled: boolean; online: boolean; dedicated: boolean; pending?: boolean; alsoServes: { id: number; name: string }[]; sipAddress: string | null; vrcListening: string | null }[] | null;
  /** recording sources only: its recording group and that group's loggers (null = not in a group) */
  recording?: {
    group: { id: number; name: string; redundancy: string; min_active_loggers: number; max_calls_per_logger: number | null; org_unit_name: string; alsoRecords: { id: number; name: string }[] };
    loggers: { id: number; name: string; enabled: boolean; mode: string; modeReason: string | null; online: boolean; lastSeenAt: string | null;
      activeCalls: number; callLimit: number; sipAddress: string | null; spoolSessions: number; eligible: boolean }[];
    inService: number;
  } | null;
  /** retired: no longer captures; what it captured is kept (retention, holds, search) */
  retired_at?: string | null; retired_by_name?: string | null; retired_reason?: string | null; recordings?: number;
  import_status?: { state?: string; detail?: string; importer?: string; at?: string; lastSuccessAt?: string | null;
    streams?: Record<string, { imported: number; skipped: number; errors: number; lastError: string | null; cursor: string | null }> };
}
export interface IdentityMapping {
  id: number; trader_id: number; integration_id: number; kind: string; value: string; valid_from: string; valid_to: string | null;
  trader_name?: string; trader_login?: string; trader_org_unit?: string; created_by_name?: string | null; ended_by_name?: string | null;
  used?: boolean; integration_name?: string; integration_type?: string;
}
export interface Sighting { integration_id: number; kind: string; value: string; first_seen: string; last_seen: string; calls: number }
