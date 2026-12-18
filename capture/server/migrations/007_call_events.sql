-- Call metadata from integrations (BT WBA first), correlation with recordings, and completeness.

-- every raw event, once (dedupe on the source's event id)
CREATE TABLE call_events (
  id               BIGSERIAL PRIMARY KEY,
  integration_id   BIGINT NOT NULL REFERENCES integrations(id) ON DELETE CASCADE,
  source_event_id  TEXT NOT NULL,
  event_time       TIMESTAMPTZ NOT NULL,
  received_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  call_ref         TEXT,
  sip_call_id      TEXT,
  state            TEXT,
  raw              JSONB NOT NULL,
  UNIQUE (integration_id, source_event_id)
);
CREATE INDEX call_events_ref ON call_events (integration_id, call_ref, event_time);

-- one row per call, rolled up from its events
CREATE TABLE source_calls (
  id                BIGSERIAL PRIMARY KEY,
  integration_id    BIGINT NOT NULL REFERENCES integrations(id) ON DELETE CASCADE,
  call_ref          TEXT NOT NULL,
  sip_call_id       TEXT,
  login             TEXT,
  turret            TEXT,
  local_extension   TEXT,
  remote_extension  TEXT,
  direction         TEXT,
  last_state        TEXT,
  states            JSONB NOT NULL DEFAULT '[]'::jsonb,   -- [{at, state}]
  start_time        TIMESTAMPTZ NOT NULL,
  end_time          TIMESTAMPTZ,
  recording_id      BIGINT REFERENCES recordings(id),
  match_rule        TEXT,
  matched_at        TIMESTAMPTZ,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (integration_id, call_ref)
);
CREATE INDEX source_calls_unmatched ON source_calls (start_time) WHERE recording_id IS NULL;
CREATE INDEX source_calls_sip ON source_calls (sip_call_id) WHERE sip_call_id IS NOT NULL;
CREATE INDEX source_calls_recording ON source_calls (recording_id);

-- what enrichment changed on a recording (the archived audio and metadata.json are never modified)
CREATE TABLE recording_enrichments (
  id             BIGSERIAL PRIMARY KEY,
  recording_id   BIGINT NOT NULL REFERENCES recordings(id) ON DELETE RESTRICT,
  source_call_id BIGINT REFERENCES source_calls(id),
  integration_id BIGINT REFERENCES integrations(id),
  match_rule     TEXT NOT NULL,
  before         JSONB NOT NULL,
  after          JSONB NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX recording_enrichments_rec ON recording_enrichments (recording_id);

-- identities each recording carried (extension, device, SIP URI …), for matching metadata later
ALTER TABLE recordings ADD COLUMN identities JSONB NOT NULL DEFAULT '[]'::jsonb;
CREATE INDEX recordings_identities ON recordings USING GIN (identities jsonb_path_ops);
CREATE INDEX recordings_start_unenriched ON recordings (start_time) WHERE metadata_status = 'siprec_only';

-- connector resume point: backfill from here after a reconnect
ALTER TABLE integrations ADD COLUMN cursor_at TIMESTAMPTZ;
