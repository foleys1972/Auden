-- Monitoring across the estate: node log capture, call quality, alerts and forwarding to email / Teams / webhooks / syslog.

-- warnings and errors (or all logs, per the capture level) sent by every node with its heartbeats
CREATE TABLE node_events (
  id           BIGSERIAL PRIMARY KEY,
  at           TIMESTAMPTZ NOT NULL,                 -- when the node logged it
  received_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  recorder_id  BIGINT REFERENCES recorders(id) ON DELETE SET NULL,
  node_name    TEXT NOT NULL,
  role         TEXT,
  level        TEXT NOT NULL CHECK (level IN ('debug', 'info', 'warn', 'error', 'fatal')),
  message      TEXT NOT NULL,
  call_id      TEXT,                                 -- SIP Call-ID, when the entry is about one call
  session_key  TEXT,                                 -- the logger's recording session, when known
  details      JSONB NOT NULL DEFAULT '{}'
);
CREATE INDEX node_events_at ON node_events (at DESC);
CREATE INDEX node_events_node ON node_events (recorder_id, at DESC);
CREATE INDEX node_events_level ON node_events (level, at DESC) WHERE level IN ('warn', 'error', 'fatal');
CREATE INDEX node_events_call ON node_events (call_id) WHERE call_id IS NOT NULL;
CREATE INDEX node_events_session ON node_events (session_key) WHERE session_key IS NOT NULL;

-- call quality, worked out from the logger's per-stream packet statistics when a recording is archived
ALTER TABLE recordings
  ADD COLUMN end_reason   TEXT,
  ADD COLUMN quality_flag TEXT CHECK (quality_flag IN ('ok', 'incomplete', 'late_start', 'no_audio')),
  ADD COLUMN quality      JSONB;
CREATE INDEX recordings_quality ON recordings (recorder_id, start_time DESC) WHERE quality_flag IS NOT NULL;

-- one row per problem (rule + target); it stays open until the condition clears
CREATE TABLE alerts (
  id              BIGSERIAL PRIMARY KEY,
  rule            TEXT NOT NULL,
  dedupe_key      TEXT NOT NULL,                     -- rule:target, e.g. node.offline:recorder:3
  severity        TEXT NOT NULL CHECK (severity IN ('info', 'warning', 'critical')),
  status          TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  title           TEXT NOT NULL,
  detail          TEXT,
  target_type     TEXT,
  target_id       TEXT,
  target_name     TEXT,
  data            JSONB NOT NULL DEFAULT '{}',
  first_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at     TIMESTAMPTZ,
  acknowledged_by BIGINT REFERENCES users(id),
  acknowledged_at TIMESTAMPTZ,
  ack_note        TEXT,
  notified_at     TIMESTAMPTZ
);
CREATE UNIQUE INDEX alerts_open_key ON alerts (dedupe_key) WHERE status = 'open';
CREATE INDEX alerts_recent ON alerts (last_at DESC);

-- every change to an alert (opened, escalated, reminder, resolved, acknowledged): what forwarding channels send
CREATE TABLE alert_events (
  id        BIGSERIAL PRIMARY KEY,
  alert_id  BIGINT NOT NULL REFERENCES alerts(id) ON DELETE CASCADE,
  at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  kind      TEXT NOT NULL CHECK (kind IN ('opened', 'escalated', 'reminder', 'resolved', 'acknowledged')),
  severity  TEXT NOT NULL,
  payload   JSONB NOT NULL
);
CREATE INDEX alert_events_alert ON alert_events (alert_id);

-- where alerts and logs are forwarded; each channel keeps its own position in each stream
CREATE TABLE alert_channels (
  id               BIGSERIAL PRIMARY KEY,
  name             TEXT NOT NULL,
  type             TEXT NOT NULL CHECK (type IN ('email', 'teams', 'webhook', 'syslog')),
  enabled          BOOLEAN NOT NULL DEFAULT true,
  config           JSONB NOT NULL DEFAULT '{}',      -- non-secret settings
  secrets          TEXT,                             -- sealed (URLs with keys, passwords, signing secrets)
  min_severity     TEXT NOT NULL DEFAULT 'warning' CHECK (min_severity IN ('info', 'warning', 'critical')),
  send_alerts      BOOLEAN NOT NULL DEFAULT true,
  send_logs_level  TEXT CHECK (send_logs_level IN ('info', 'warn', 'error')),   -- NULL = don't forward node logs
  send_audit       BOOLEAN NOT NULL DEFAULT false,
  alert_cursor     BIGINT NOT NULL DEFAULT 0,
  log_cursor       BIGINT NOT NULL DEFAULT 0,
  audit_cursor     BIGINT NOT NULL DEFAULT 0,
  last_ok_at       TIMESTAMPTZ,
  last_error       TEXT,
  last_error_at    TIMESTAMPTZ,
  failures         INTEGER NOT NULL DEFAULT 0,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX alert_channels_name ON alert_channels (lower(name));

-- new permissions: everyone who can see archive status can see estate health; administrators manage it
UPDATE roles SET permissions = array_append(permissions, 'monitoring.view')
  WHERE 'archive.view' = ANY(permissions) AND NOT 'monitoring.view' = ANY(permissions);
UPDATE roles SET permissions = array_append(permissions, 'monitoring.manage')
  WHERE 'settings.manage' = ANY(permissions) AND NOT 'monitoring.manage' = ANY(permissions);
