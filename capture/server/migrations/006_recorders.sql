-- Recorder nodes (they authenticate to the ingest API with a per-recorder token) and ingest bookkeeping.
CREATE TABLE recorders (
  id             BIGSERIAL PRIMARY KEY,
  name           TEXT NOT NULL,
  org_unit_id    BIGINT NOT NULL REFERENCES org_units(id),         -- site it serves (default scope for its calls)
  integration_id BIGINT REFERENCES integrations(id),                -- SIPREC source whose identity mappings apply
  token_hash     TEXT NOT NULL,                                     -- SHA-256 of the token; the token itself is shown once
  token_hint     TEXT NOT NULL,                                     -- last 4 characters, to tell tokens apart
  enabled        BOOLEAN NOT NULL DEFAULT true,
  last_seen_at   TIMESTAMPTZ,
  status         JSONB NOT NULL DEFAULT '{}'::jsonb,                -- last heartbeat: calls, spool, version, address
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX recorders_name ON recorders (lower(name));

-- one row per uploaded recording session, so retries are idempotent
CREATE TABLE ingest_sessions (
  recorder_id  BIGINT NOT NULL REFERENCES recorders(id),
  session_key  TEXT NOT NULL,
  recording_id BIGINT NOT NULL REFERENCES recordings(id),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (recorder_id, session_key)
);

-- capture never waits for metadata: a call is archived with whatever SIPREC carried and enriched later
ALTER TABLE recordings
  ADD COLUMN metadata_status TEXT NOT NULL DEFAULT 'siprec_only' CHECK (metadata_status IN ('siprec_only', 'enriched')),
  ADD COLUMN recorder_id     BIGINT REFERENCES recorders(id);
UPDATE recordings SET metadata_status = 'enriched' WHERE trader_id IS NOT NULL OR line_id IS NOT NULL;
CREATE INDEX recordings_not_enriched ON recordings (start_time DESC) WHERE metadata_status = 'siprec_only';
