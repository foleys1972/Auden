-- Calls per logger, set per recording group (pool). A logger takes the lowest of: this pool limit,
-- its own max_sessions, and what its RTP port range holds (reported by the logger). NULL = no pool limit.
ALTER TABLE recording_groups
  ADD COLUMN max_calls_per_logger INTEGER CHECK (max_calls_per_logger IS NULL OR (max_calls_per_logger > 0 AND max_calls_per_logger <= 10000));
