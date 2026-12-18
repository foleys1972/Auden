-- A transcription server is a node, like an import server: it heartbeats, can be drained, and pulls
-- calls that have finished the speech check. It does not take SIP calls.

ALTER TABLE recorders DROP CONSTRAINT IF EXISTS recorders_role_check;
ALTER TABLE recorders ADD CONSTRAINT recorders_role_check CHECK (role IN ('logger', 'router', 'importer', 'transcriber'));

ALTER TABLE node_join_requests DROP CONSTRAINT IF EXISTS node_join_requests_role_check;
ALTER TABLE node_join_requests ADD CONSTRAINT node_join_requests_role_check CHECK (role IN ('logger', 'router', 'importer', 'transcriber'));

ALTER TABLE ingest_queue DROP CONSTRAINT IF EXISTS ingest_queue_state_check;
ALTER TABLE ingest_queue ADD CONSTRAINT ingest_queue_state_check
  CHECK (state IN ('queued', 'processing', 'failed', 'done', 'parked', 'awaiting_transcript'));

ALTER TABLE ingest_queue
  ADD COLUMN transcriber_id BIGINT REFERENCES recorders(id),
  ADD COLUMN transcript_claimed_at TIMESTAMPTZ;

CREATE INDEX ingest_queue_transcript ON ingest_queue (id) WHERE state = 'awaiting_transcript';
