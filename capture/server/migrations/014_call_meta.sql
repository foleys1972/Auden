-- Call metadata with Verint Verba / VFC field names (services/call-meta.js): devices, MAC and IP addresses,
-- Cisco call references and GUID, transfers, conversation figures (silence, crosstalk), and why a field is empty.
ALTER TABLE recordings ADD COLUMN call_meta JSONB;
-- look-ups by the identifiers people search for
CREATE INDEX recordings_call_meta_ids ON recordings USING GIN (call_meta jsonb_path_ops);
