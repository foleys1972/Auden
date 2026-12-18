-- Post-processing before archiving. A logger's upload is received and staged, then processed in order —
-- speech check, transcription (when a service is configured), combining TX and RX into one file (optional) —
-- and only then archived write-once. If processing keeps failing, the recording is archived as received.

CREATE TABLE ingest_queue (
  id              BIGSERIAL PRIMARY KEY,
  recorder_id     BIGINT NOT NULL REFERENCES recorders(id),
  session_key     TEXT NOT NULL,
  payload         JSONB NOT NULL,          -- the logger's session as posted (streams with hashes and statistics, metadata)
  dir             TEXT NOT NULL,           -- staged files on the console
  state           TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'processing', 'failed', 'done')),
  stage           TEXT,                    -- last stage reached
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_error      TEXT,
  recording_id    BIGINT REFERENCES recordings(id) ON DELETE SET NULL,
  received_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  done_at         TIMESTAMPTZ,
  UNIQUE (recorder_id, session_key)
);
CREATE INDEX ingest_queue_todo ON ingest_queue (next_attempt_at) WHERE state IN ('queued', 'processing');

ALTER TABLE recordings
  ADD COLUMN speech_flag    TEXT CHECK (speech_flag IN ('speech', 'one_way', 'no_speech')),
  ADD COLUMN archive_format TEXT CHECK (archive_format IN ('separate', 'stereo', 'mono'));
