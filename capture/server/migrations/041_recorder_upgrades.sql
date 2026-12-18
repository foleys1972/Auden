CREATE TABLE recorder_upgrade_packages (
  id BIGSERIAL PRIMARY KEY,
  version TEXT NOT NULL UNIQUE CHECK (version ~ '^[0-9]+(\.[0-9]+){2,3}$'),
  file_name TEXT NOT NULL,
  storage_key TEXT NOT NULL UNIQUE,
  sha256 CHAR(64) NOT NULL,
  size_bytes BIGINT NOT NULL CHECK (size_bytes > 0),
  uploaded_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  uploaded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE recorder_upgrade_requests (
  id BIGSERIAL PRIMARY KEY,
  recorder_id BIGINT NOT NULL REFERENCES recorders(id) ON DELETE CASCADE,
  package_id BIGINT NOT NULL REFERENCES recorder_upgrade_packages(id) ON DELETE RESTRICT,
  requested_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  requested_instance TEXT NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'delivered', 'installing', 'completed', 'failed', 'cancelled')),
  requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  delivered_at TIMESTAMPTZ,
  installing_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  error TEXT
);

CREATE INDEX recorder_upgrade_requests_open
  ON recorder_upgrade_requests (status, recorder_id)
  WHERE status IN ('pending', 'delivered', 'installing');
