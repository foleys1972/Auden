-- Which transcription model produced a recording's transcript (Auden Oversight reports it with the lines):
-- { id, name, provider, model, location: local | cloud, node }. Null for calls transcribed before this existed.
ALTER TABLE recordings ADD COLUMN IF NOT EXISTS transcript_engine JSONB;
