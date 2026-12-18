-- Preserve the local clock values used when a recording is archived. Older
-- recordings retain their existing UTC timestamp and time-zone snapshot.
ALTER TABLE recordings
  ADD COLUMN recorded_local_start TEXT,
  ADD COLUMN recorded_local_end TEXT;
