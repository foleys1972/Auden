CREATE TABLE recorder_restart_requests (
  id                 BIGSERIAL PRIMARY KEY,
  recorder_id        BIGINT NOT NULL REFERENCES recorders(id) ON DELETE CASCADE,
  requested_by       BIGINT REFERENCES users(id) ON DELETE SET NULL,
  requested_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  requested_instance TEXT NOT NULL,
  reason             TEXT NOT NULL,
  status             TEXT NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending', 'delivered', 'completed', 'cancelled')),
  delivered_at       TIMESTAMPTZ,
  completed_at       TIMESTAMPTZ
);
CREATE UNIQUE INDEX recorder_restart_requests_one_open
  ON recorder_restart_requests (recorder_id) WHERE status IN ('pending', 'delivered');
