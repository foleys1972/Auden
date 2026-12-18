-- A new server (logger, router or import server) asks to join from the SIPRec Node app. An admin approves it in the
-- console, which registers the node; the app then collects its token itself (polling with its own secret).
-- Nothing is copied by hand. The token waits sealed until it is collected, then is removed.
CREATE TABLE node_join_requests (
  id            BIGSERIAL PRIMARY KEY,
  role          TEXT NOT NULL CHECK (role IN ('logger', 'router', 'importer')),
  name          TEXT NOT NULL,
  hostname      TEXT,
  advertise_ip  TEXT,                    -- the address the node says SBCs / routers reach it on
  local_ips     TEXT[] NOT NULL DEFAULT '{}',
  source_ip     TEXT,                    -- the address the request came from, as the console saw it
  app_version   TEXT,
  code          TEXT NOT NULL,           -- short code shown in the app and in the console, so the admin can match them
  secret_hash   TEXT NOT NULL,           -- the app polls with its secret; only its hash is kept
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'collected', 'cancelled')),
  recorder_id   BIGINT REFERENCES recorders(id) ON DELETE SET NULL,
  sealed_token  TEXT,                    -- approved, not yet collected
  reason        TEXT,                    -- why it was rejected
  requested_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at    TIMESTAMPTZ,
  decided_by    BIGINT REFERENCES users(id),
  collected_at  TIMESTAMPTZ
);
CREATE INDEX node_join_requests_pending ON node_join_requests (requested_at) WHERE status = 'pending';
