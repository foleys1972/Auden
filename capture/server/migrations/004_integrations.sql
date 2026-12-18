-- Integrations (configured metadata/recording sources) and effective-dated identity mappings
-- (integration + kind + value → trader). History is kept so old calls stay attributed correctly.

CREATE TABLE integrations (
  id            BIGSERIAL PRIMARY KEY,
  type          TEXT NOT NULL,
  name          TEXT NOT NULL,
  org_unit_id   BIGINT NOT NULL REFERENCES org_units(id) ON DELETE RESTRICT,
  enabled       BOOLEAN NOT NULL DEFAULT false,
  pool_mode     TEXT NOT NULL DEFAULT 'failover' CHECK (pool_mode IN ('failover', 'round_robin', 'all_active', 'none')),
  config        JSONB NOT NULL DEFAULT '{}'::jsonb,   -- non-secret settings, shared by every server in the pool
  secrets       TEXT,                                  -- AES-256-GCM encrypted JSON, never returned to clients
  status        TEXT NOT NULL DEFAULT 'not_running' CHECK (status IN ('not_running', 'connected', 'degraded', 'error')),
  status_detail TEXT,
  last_seen_at  TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX integrations_name ON integrations (lower(name));

-- the server pool behind an integration (CUCM publisher + subscribers, WBA primary/secondary, SBC pair …)
CREATE TABLE integration_endpoints (
  id             BIGSERIAL PRIMARY KEY,
  integration_id BIGINT NOT NULL REFERENCES integrations(id) ON DELETE CASCADE,
  name           TEXT NOT NULL,
  address        TEXT NOT NULL,                  -- host, host:port or URL, per integration type
  priority       INTEGER NOT NULL DEFAULT 1,     -- failover order: 1 is tried first
  enabled        BOOLEAN NOT NULL DEFAULT true,
  status         TEXT NOT NULL DEFAULT 'unknown' CHECK (status IN ('unknown', 'up', 'down', 'degraded')),
  status_detail  TEXT,
  last_seen_at   TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX integration_endpoints_address ON integration_endpoints (integration_id, lower(address));
CREATE INDEX integration_endpoints_integration ON integration_endpoints (integration_id, priority);

CREATE TABLE trader_identities (
  id             BIGSERIAL PRIMARY KEY,
  trader_id      BIGINT NOT NULL REFERENCES traders(id) ON DELETE RESTRICT,
  integration_id BIGINT NOT NULL REFERENCES integrations(id) ON DELETE RESTRICT,
  kind           TEXT NOT NULL,
  value          TEXT NOT NULL,
  value_norm     TEXT NOT NULL,
  valid_from     TIMESTAMPTZ NOT NULL DEFAULT now(),
  valid_to       TIMESTAMPTZ,
  created_by     BIGINT REFERENCES users(id),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_by       BIGINT REFERENCES users(id),
  CHECK (valid_to IS NULL OR valid_to > valid_from)
);
CREATE INDEX trader_identities_lookup ON trader_identities (integration_id, kind, value_norm, valid_from);
CREATE INDEX trader_identities_trader ON trader_identities (trader_id);
-- only one current owner of an identity at a time
CREATE UNIQUE INDEX trader_identities_current ON trader_identities (integration_id, kind, value_norm) WHERE valid_to IS NULL;

-- identities seen on calls that matched nobody: the "unmapped" work list
CREATE TABLE identity_sightings (
  integration_id BIGINT NOT NULL REFERENCES integrations(id) ON DELETE CASCADE,
  kind           TEXT NOT NULL,
  value          TEXT NOT NULL,
  value_norm     TEXT NOT NULL,
  first_seen     TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen      TIMESTAMPTZ NOT NULL DEFAULT now(),
  calls          INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (integration_id, kind, value_norm)
);

ALTER TABLE recordings
  ADD COLUMN integration_id BIGINT REFERENCES integrations(id),
  ADD COLUMN identity_id    BIGINT REFERENCES trader_identities(id),
  ADD COLUMN trader_match   TEXT;   -- how the trader was resolved, e.g. 'identity extension=1234' or 'login'

UPDATE roles SET permissions = array_append(permissions, 'integrations.manage'), updated_at = now()
WHERE builtin AND name = 'Administrator' AND NOT ('integrations.manage' = ANY(permissions));
