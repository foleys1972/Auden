-- Leavers: a person who leaves is retired (not deleted). Their recordings stay searchable under normal retention.
ALTER TABLE traders
  ADD COLUMN left_at     TIMESTAMPTZ,
  ADD COLUMN left_reason TEXT,
  ADD COLUMN retired_by  BIGINT REFERENCES users(id);
CREATE INDEX traders_left ON traders (left_at) WHERE left_at IS NOT NULL;
