-- Recorder console schema v1
-- Recordings are never deleted: purge removes the audio and keeps the row as a tombstone.

CREATE TABLE org_units (
  id             BIGSERIAL PRIMARY KEY,
  parent_id      BIGINT REFERENCES org_units(id) ON DELETE RESTRICT,
  type           TEXT NOT NULL CHECK (type IN ('firm', 'region', 'site', 'desk', 'team')),
  name           TEXT NOT NULL,
  description    TEXT,
  retention_days INTEGER CHECK (retention_days IS NULL OR retention_days > 0), -- NULL = inherit
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX org_units_sibling_name ON org_units (COALESCE(parent_id, 0), lower(name));
CREATE UNIQUE INDEX org_units_single_root ON org_units ((true)) WHERE parent_id IS NULL;

CREATE TABLE users (
  id                   BIGSERIAL PRIMARY KEY,
  username             TEXT NOT NULL,
  display_name         TEXT NOT NULL,
  email                TEXT,
  password_hash        TEXT NOT NULL,
  role                 TEXT NOT NULL CHECK (role IN ('admin', 'compliance', 'supervisor', 'auditor')),
  org_unit_id          BIGINT NOT NULL REFERENCES org_units(id),
  active               BOOLEAN NOT NULL DEFAULT true,
  must_change_password BOOLEAN NOT NULL DEFAULT false,
  failed_logins        INTEGER NOT NULL DEFAULT 0,
  locked_until         TIMESTAMPTZ,
  last_login_at        TIMESTAMPTZ,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_username ON users (lower(username));

CREATE TABLE traders (
  id           BIGSERIAL PRIMARY KEY,
  org_unit_id  BIGINT NOT NULL REFERENCES org_units(id),
  login        TEXT NOT NULL,          -- WBA login
  display_name TEXT NOT NULL,
  turret       TEXT,
  extension    TEXT,
  active       BOOLEAN NOT NULL DEFAULT true,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX traders_login ON traders (lower(login));
CREATE INDEX traders_org ON traders (org_unit_id);

CREATE TABLE lines (
  id               BIGSERIAL PRIMARY KEY,
  org_unit_id      BIGINT NOT NULL REFERENCES org_units(id),
  name             TEXT NOT NULL,
  type             TEXT NOT NULL CHECK (type IN ('hoot', 'ard', 'mrd', 'dial')),
  local_extension  TEXT,
  remote_extension TEXT,
  turret           TEXT,
  counterparty     TEXT,
  description      TEXT,
  retention_days   INTEGER CHECK (retention_days IS NULL OR retention_days > 0), -- NULL = inherit from org
  enabled          BOOLEAN NOT NULL DEFAULT true,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX lines_name ON lines (lower(name));
CREATE INDEX lines_org ON lines (org_unit_id);

CREATE TABLE recordings (
  id                   BIGSERIAL PRIMARY KEY,
  uuid                 UUID NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  sip_call_id          TEXT,
  call_ref             TEXT,
  org_unit_id          BIGINT NOT NULL REFERENCES org_units(id),
  line_id              BIGINT REFERENCES lines(id),
  trader_id            BIGINT REFERENCES traders(id),
  direction            TEXT NOT NULL DEFAULT 'unknown' CHECK (direction IN ('inbound', 'outbound', 'internal', 'unknown')),
  local_party          TEXT,
  remote_party         TEXT,
  counterparty         TEXT,
  start_time           TIMESTAMPTZ NOT NULL,
  end_time             TIMESTAMPTZ,
  duration_ms          BIGINT,
  status               TEXT NOT NULL DEFAULT 'archived' CHECK (status IN ('recording', 'archived', 'purged', 'error')),
  retention_days       INTEGER NOT NULL,
  retention_until      TIMESTAMPTZ NOT NULL,
  archive_key          TEXT UNIQUE,
  archive_bytes        BIGINT,
  manifest_sha256      TEXT,
  archived_at          TIMESTAMPTZ,
  purged_at            TIMESTAMPTZ,
  integrity_status     TEXT NOT NULL DEFAULT 'unverified' CHECK (integrity_status IN ('unverified', 'ok', 'failed')),
  integrity_checked_at TIMESTAMPTZ,
  notes                TEXT,
  search_tsv           TSVECTOR,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX recordings_start ON recordings (start_time DESC);
CREATE INDEX recordings_org_start ON recordings (org_unit_id, start_time DESC);
CREATE INDEX recordings_trader ON recordings (trader_id, start_time DESC);
CREATE INDEX recordings_line ON recordings (line_id, start_time DESC);
CREATE INDEX recordings_call_ref ON recordings (call_ref) WHERE call_ref IS NOT NULL;
CREATE INDEX recordings_sip_call_id ON recordings (sip_call_id) WHERE sip_call_id IS NOT NULL;
CREATE INDEX recordings_retention ON recordings (retention_until) WHERE status = 'archived';
CREATE INDEX recordings_tsv ON recordings USING GIN (search_tsv);

CREATE TABLE recording_streams (
  id              BIGSERIAL PRIMARY KEY,
  recording_id    BIGINT NOT NULL REFERENCES recordings(id) ON DELETE RESTRICT,
  label           TEXT NOT NULL,
  role            TEXT NOT NULL CHECK (role IN ('local', 'remote', 'mixed')),
  participant_aor TEXT,
  participant_name TEXT,
  file_key        TEXT NOT NULL,
  codec           TEXT NOT NULL DEFAULT 'pcm_s16le',
  sample_rate     INTEGER NOT NULL DEFAULT 8000,
  size_bytes      BIGINT NOT NULL,
  duration_ms     BIGINT NOT NULL,
  sha256          TEXT NOT NULL,
  UNIQUE (recording_id, label)
);

CREATE TABLE transcript_segments (
  id           BIGSERIAL PRIMARY KEY,
  recording_id BIGINT NOT NULL REFERENCES recordings(id) ON DELETE RESTRICT,
  stream_label TEXT,
  speaker      TEXT,
  start_ms     INTEGER NOT NULL,
  end_ms       INTEGER NOT NULL,
  text         TEXT NOT NULL,
  confidence   REAL
);
CREATE INDEX transcript_segments_rec ON transcript_segments (recording_id, start_ms);

CREATE TABLE legal_holds (
  id             BIGSERIAL PRIMARY KEY,
  name           TEXT NOT NULL,
  case_ref       TEXT,
  reason         TEXT NOT NULL,
  -- {"type":"recordings|trader|line|org_unit","ids":[..],"from":iso|null,"to":iso|null}
  scope          JSONB NOT NULL,
  status         TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'released')),
  created_by     BIGINT NOT NULL REFERENCES users(id),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  released_by    BIGINT REFERENCES users(id),
  released_at    TIMESTAMPTZ,
  release_reason TEXT
);

CREATE TABLE legal_hold_items (
  hold_id      BIGINT NOT NULL REFERENCES legal_holds(id) ON DELETE RESTRICT,
  recording_id BIGINT NOT NULL REFERENCES recordings(id) ON DELETE RESTRICT,
  added_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (hold_id, recording_id)
);
CREATE INDEX legal_hold_items_rec ON legal_hold_items (recording_id);

CREATE TABLE exports (
  id                  BIGSERIAL PRIMARY KEY,
  uuid                UUID NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  requested_by        BIGINT NOT NULL REFERENCES users(id),
  reason              TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'building', 'ready', 'failed', 'expired')),
  recording_ids       BIGINT[] NOT NULL,
  include_transcripts BOOLEAN NOT NULL DEFAULT true,
  encrypted           BOOLEAN NOT NULL DEFAULT true,
  file_key            TEXT,
  size_bytes          BIGINT,
  sha256              TEXT,
  error               TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at        TIMESTAMPTZ,
  expires_at          TIMESTAMPTZ,
  download_count      INTEGER NOT NULL DEFAULT 0,
  last_downloaded_at  TIMESTAMPTZ
);

CREATE TABLE settings (
  key        TEXT PRIMARY KEY,
  value      JSONB NOT NULL,
  updated_by BIGINT REFERENCES users(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Tamper-evident audit trail: each row's hash covers the previous row's hash.
CREATE TABLE audit_log (
  id          BIGSERIAL PRIMARY KEY,
  at          TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  user_id     BIGINT,
  username    TEXT NOT NULL,
  ip          TEXT,
  action      TEXT NOT NULL,
  target_type TEXT,
  target_id   TEXT,
  details     JSONB NOT NULL DEFAULT '{}'::jsonb,
  prev_hash   TEXT NOT NULL,
  hash        TEXT NOT NULL
);
CREATE INDEX audit_log_at ON audit_log (at DESC);
CREATE INDEX audit_log_target ON audit_log (target_type, target_id);
CREATE INDEX audit_log_user ON audit_log (user_id, at DESC);

CREATE FUNCTION audit_log_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only';
END $$;
CREATE TRIGGER audit_log_no_update BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_immutable();

-- Rebuilds a recording's search vector from its parties, references, notes and transcript.
CREATE FUNCTION refresh_recording_search(rec_id BIGINT) RETURNS void LANGUAGE sql AS $$
  UPDATE recordings r SET search_tsv =
      setweight(to_tsvector('simple', concat_ws(' ', r.local_party, r.remote_party, r.counterparty,
                                               r.call_ref, r.sip_call_id, t.display_name, t.login, l.name)), 'A')
   || setweight(to_tsvector('english', coalesce(r.notes, '')), 'B')
   || setweight(to_tsvector('english', coalesce(
        (SELECT string_agg(s.text, ' ' ORDER BY s.start_ms) FROM transcript_segments s WHERE s.recording_id = r.id), '')), 'C')
  FROM recordings r2
  LEFT JOIN traders t ON t.id = r2.trader_id
  LEFT JOIN lines l ON l.id = r2.line_id
  WHERE r.id = rec_id AND r2.id = rec_id;
$$;
