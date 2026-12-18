-- A WBA feed enriches the recordings of one SIPREC integration. Until it is assigned, its calls are stored and not matched.
ALTER TABLE integrations
  ADD COLUMN metadata_for_id BIGINT REFERENCES integrations(id) ON DELETE SET NULL;

CREATE INDEX integrations_metadata_for ON integrations (metadata_for_id) WHERE metadata_for_id IS NOT NULL;
