-- 'parked': a job only the process that queued it runs (tests on a database shared with a live console).
-- The console's queue runner claims 'queued' jobs only, and parked jobs are not counted as a backlog.
ALTER TABLE ingest_queue DROP CONSTRAINT IF EXISTS ingest_queue_state_check;
ALTER TABLE ingest_queue ADD CONSTRAINT ingest_queue_state_check CHECK (state IN ('queued', 'processing', 'failed', 'done', 'parked'));
