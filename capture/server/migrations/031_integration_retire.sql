-- An integration that is no longer used is retired, not deleted: what it recorded stays (retention, legal holds,
-- search and replay are unchanged) and the record of where it came from stays with it. Retiring stops capture: the
-- integration is disabled, leaves its recording groups, its servers are disabled and its current identity mappings
-- end (their history is kept). Only an integration that never recorded anything can be deleted.
ALTER TABLE integrations
  ADD COLUMN retired_at     TIMESTAMPTZ,
  ADD COLUMN retired_by     BIGINT REFERENCES users(id),
  ADD COLUMN retired_reason TEXT;
