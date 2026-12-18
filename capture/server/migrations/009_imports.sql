-- Import servers: pull recordings and chats from cloud platforms (Zoom, Genesys Cloud, Microsoft Teams, Bloomberg)
-- and archive them alongside SIPREC calls, so org scope, retention, legal holds, search and export apply unchanged.

-- a third node role: importers fetch from cloud APIs / feed files and upload through the ingest API
ALTER TABLE recorders DROP CONSTRAINT recorders_role_check;
ALTER TABLE recorders ADD CONSTRAINT recorders_role_check CHECK (role IN ('logger', 'router', 'importer'));

-- which import server pulls this integration (one at a time, so nothing is imported twice)
ALTER TABLE integrations ADD COLUMN importer_id BIGINT REFERENCES recorders(id) ON DELETE SET NULL;
ALTER TABLE integrations ADD COLUMN import_status JSONB NOT NULL DEFAULT '{}'::jsonb;  -- last report from the importer

-- every archived communication: a call (voice), a video meeting or a chat conversation
ALTER TABLE recordings
  ADD COLUMN media_type TEXT NOT NULL DEFAULT 'voice' CHECK (media_type IN ('voice', 'video', 'chat')),
  ADD COLUMN channel    TEXT,     -- e.g. siprec, zoom_meeting, zoom_phone, zoom_chat, genesys_voice, genesys_chat, teams_chat, bloomberg_ib, bloomberg_msg
  ADD COLUMN subject    TEXT,     -- meeting topic, chat room / channel name, message subject
  ADD COLUMN source_ref TEXT;     -- the platform's own id for this item (dedupe key, per integration)
CREATE UNIQUE INDEX recordings_source_ref ON recordings (integration_id, source_ref) WHERE source_ref IS NOT NULL;
CREATE INDEX recordings_media ON recordings (media_type, start_time DESC);

-- archived files of a recording: audio streams (as before), the platform's original file, chat batches, attachments
ALTER TABLE recording_streams
  ADD COLUMN kind         TEXT NOT NULL DEFAULT 'audio' CHECK (kind IN ('audio', 'original', 'chat', 'attachment')),
  ADD COLUMN file_name    TEXT,   -- name as delivered by the platform (originals, attachments)
  ADD COLUMN content_type TEXT;

-- everyone in a conversation, so a person finds every chat or meeting they took part in, not only the ones filed under them
CREATE TABLE recording_participants (
  recording_id BIGINT NOT NULL REFERENCES recordings(id) ON DELETE RESTRICT,
  kind         TEXT NOT NULL,          -- identity kind of the integration (email, upn, login, userId, phone …)
  value        TEXT NOT NULL,
  value_norm   TEXT NOT NULL,
  display_name TEXT,
  internal     BOOLEAN,                -- NULL = unknown
  trader_id    BIGINT REFERENCES traders(id),
  PRIMARY KEY (recording_id, kind, value_norm)
);
CREATE INDEX recording_participants_trader ON recording_participants (trader_id) WHERE trader_id IS NOT NULL;

-- chat messages. Every version of an edited message is kept (revision = the platform's modified time).
CREATE TABLE chat_messages (
  id             BIGSERIAL PRIMARY KEY,
  recording_id   BIGINT NOT NULL REFERENCES recordings(id) ON DELETE RESTRICT,
  source_msg_id  TEXT NOT NULL,
  revision       TEXT NOT NULL DEFAULT '',
  sent_at        TIMESTAMPTZ NOT NULL,
  sender_kind    TEXT,
  sender_value   TEXT,
  sender_name    TEXT,
  body           TEXT NOT NULL DEFAULT '',
  body_format    TEXT NOT NULL DEFAULT 'text' CHECK (body_format IN ('text', 'html')),
  event          TEXT NOT NULL DEFAULT 'message' CHECK (event IN ('message', 'edited', 'deleted', 'joined', 'left', 'system', 'attachment')),
  attachments    JSONB NOT NULL DEFAULT '[]'::jsonb,   -- [{name, size, stream label if archived}]
  reply_to       TEXT,
  batch_label    TEXT NOT NULL,                        -- archived chat batch file that holds this message
  UNIQUE (recording_id, source_msg_id, revision)
);
CREATE INDEX chat_messages_rec ON chat_messages (recording_id, sent_at, id);

-- importer resume points, one per integration and stream (e.g. zoom: meetings / phone / chat)
CREATE TABLE import_cursors (
  integration_id BIGINT NOT NULL REFERENCES integrations(id) ON DELETE CASCADE,
  stream         TEXT NOT NULL,
  cursor         JSONB NOT NULL,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (integration_id, stream)
);

-- search covers chat text and subjects too
CREATE OR REPLACE FUNCTION refresh_recording_search(rec_id BIGINT) RETURNS void LANGUAGE sql AS $$
  UPDATE recordings r SET search_tsv =
      setweight(to_tsvector('simple', concat_ws(' ', r.local_party, r.remote_party, r.counterparty, r.subject,
                                               r.call_ref, r.sip_call_id, t.display_name, t.login, l.name,
        (SELECT string_agg(concat_ws(' ', p.value, p.display_name), ' ') FROM recording_participants p WHERE p.recording_id = r.id))), 'A')
   || setweight(to_tsvector('english', concat_ws(' ', r.subject, r.notes)), 'B')
   || setweight(to_tsvector('english', coalesce(
        (SELECT string_agg(s.text, ' ' ORDER BY s.start_ms) FROM transcript_segments s WHERE s.recording_id = r.id), '')), 'C')
   || setweight(to_tsvector('english', coalesce(
        (SELECT string_agg(m.body, ' ' ORDER BY m.sent_at, m.id) FROM chat_messages m WHERE m.recording_id = r.id), '')), 'C')
  FROM recordings r2
  LEFT JOIN traders t ON t.id = r2.trader_id
  LEFT JOIN lines l ON l.id = r2.line_id
  WHERE r.id = rec_id AND r2.id = rec_id;
$$;

UPDATE recordings SET channel = 'siprec' WHERE channel IS NULL AND recorder_id IS NOT NULL;
