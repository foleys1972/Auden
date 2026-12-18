-- Recording topology (spec Part 9): recording groups, logger/router roles, server modes and maintenance windows.

CREATE TABLE recording_groups (
  id                 BIGSERIAL PRIMARY KEY,
  name               TEXT NOT NULL,
  org_unit_id        BIGINT NOT NULL REFERENCES org_units(id),           -- site the group serves
  redundancy         TEXT NOT NULL DEFAULT 'n_plus_1' CHECK (redundancy IN ('n_plus_1', '2n')),
  min_active_loggers INTEGER NOT NULL DEFAULT 1 CHECK (min_active_loggers >= 0),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX recording_groups_name ON recording_groups (lower(name));

-- which sources (integrations) a group records; a source belongs to one group
CREATE TABLE recording_group_sources (
  group_id       BIGINT NOT NULL REFERENCES recording_groups(id) ON DELETE CASCADE,
  integration_id BIGINT NOT NULL UNIQUE REFERENCES integrations(id) ON DELETE CASCADE,
  PRIMARY KEY (group_id, integration_id)
);

-- loggers capture media; routers place new calls on loggers (no media, no call state)
ALTER TABLE recorders
  ADD COLUMN role         TEXT NOT NULL DEFAULT 'logger' CHECK (role IN ('logger', 'router')),
  ADD COLUMN group_id     BIGINT REFERENCES recording_groups(id),
  ADD COLUMN mode         TEXT NOT NULL DEFAULT 'active' CHECK (mode IN ('active', 'draining', 'maintenance')),
  ADD COLUMN mode_reason  TEXT,
  ADD COLUMN mode_set_by  BIGINT REFERENCES users(id),
  ADD COLUMN mode_set_at  TIMESTAMPTZ,
  ADD COLUMN max_sessions INTEGER NOT NULL DEFAULT 500 CHECK (max_sessions > 0);

-- their servers (SBC, CUCM node, WBA server): maintenance = stop using it, suppress alarms
ALTER TABLE integration_endpoints
  ADD COLUMN mode        TEXT NOT NULL DEFAULT 'active' CHECK (mode IN ('active', 'maintenance')),
  ADD COLUMN mode_reason TEXT,
  ADD COLUMN mode_set_by BIGINT REFERENCES users(id),
  ADD COLUMN mode_set_at TIMESTAMPTZ;

CREATE TABLE maintenance_windows (
  id          BIGSERIAL PRIMARY KEY,
  target_type TEXT NOT NULL CHECK (target_type IN ('recorder', 'endpoint')),
  target_id   BIGINT NOT NULL,
  starts_at   TIMESTAMPTZ NOT NULL,
  ends_at     TIMESTAMPTZ NOT NULL,
  reason      TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'active', 'done', 'cancelled')),
  created_by  BIGINT REFERENCES users(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at)
);
CREATE INDEX maintenance_windows_due ON maintenance_windows (status, starts_at);
