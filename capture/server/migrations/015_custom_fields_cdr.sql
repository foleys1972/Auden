-- Custom fields per integration, and Cisco CUCM CDR import.

-- A custom field on an integration: where its value comes from on that integration's calls
--   source cdr          a CUCM CDR column (e.g. originalCalledPartyNumber, huntPilotDN)
--          sip_header   a header of the recording INVITE (e.g. Cisco-Guid, P-Asserted-Identity)
--          cisco_param  a Built-in-Bridge From-URI parameter (e.g. x-nearenddevice)
--          siprec       a field of the SIPREC metadata (e.g. caller.name)
--          wba          a field of the turret call record (e.g. turret, login)
--          import       a field of the imported platform record (dotted path)
CREATE TABLE integration_fields (
  id             BIGSERIAL PRIMARY KEY,
  integration_id BIGINT NOT NULL REFERENCES integrations(id) ON DELETE CASCADE,
  key            TEXT NOT NULL CHECK (key ~ '^[a-z][a-z0-9_]{0,39}$'),
  label          TEXT NOT NULL,
  source         TEXT NOT NULL CHECK (source IN ('cdr', 'sip_header', 'cisco_param', 'siprec', 'wba', 'import')),
  path           TEXT NOT NULL,
  extract        TEXT,                       -- optional regular expression; the first capture group (or the match) is kept
  searchable     BOOLEAN NOT NULL DEFAULT true,
  position       INTEGER NOT NULL DEFAULT 0,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (integration_id, key)
);

-- custom field values on a recording: { key: value }, with where each came from in call_meta.customSources
ALTER TABLE recordings ADD COLUMN custom_fields JSONB NOT NULL DEFAULT '{}'::jsonb;
CREATE INDEX recordings_custom_fields ON recordings USING GIN (custom_fields jsonb_path_ops);

-- CUCM CDR records (one per call leg pair), as read from the CDR files CUCM pushes to the console
CREATE TABLE cdr_records (
  id              BIGSERIAL PRIMARY KEY,
  integration_id  BIGINT NOT NULL REFERENCES integrations(id) ON DELETE CASCADE,
  pkid            TEXT,                       -- CUCM's unique id for the record
  global_call_id  TEXT,                       -- globalCallID_callManagerId:globalCallID_callId
  orig_leg        TEXT,                       -- origLegCallIdentifier
  dest_leg        TEXT,                       -- destLegIdentifier
  originated_at   TIMESTAMPTZ,
  connected_at    TIMESTAMPTZ,
  disconnected_at TIMESTAMPTZ,
  duration_s      INTEGER,
  calling_number  TEXT,
  original_called TEXT,
  final_called    TEXT,
  last_redirect   TEXT,
  orig_device     TEXT,
  dest_device     TEXT,
  fields          JSONB NOT NULL,             -- every column of the record, as CUCM wrote it
  file_name       TEXT,
  received_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (integration_id, pkid)
);
CREATE INDEX cdr_records_orig_leg ON cdr_records (integration_id, orig_leg);
CREATE INDEX cdr_records_dest_leg ON cdr_records (integration_id, dest_leg);
CREATE INDEX cdr_records_time ON cdr_records (integration_id, originated_at DESC);

-- which CDR a recording was matched with
ALTER TABLE recordings ADD COLUMN cdr_record_id BIGINT REFERENCES cdr_records(id) ON DELETE SET NULL;
ALTER TABLE recording_enrichments ADD COLUMN cdr_record_id BIGINT REFERENCES cdr_records(id) ON DELETE SET NULL;

-- last CDR import pass per integration (folder, files, rows, errors)
ALTER TABLE integrations ADD COLUMN cdr_status JSONB NOT NULL DEFAULT '{}'::jsonb;
