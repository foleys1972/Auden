CREATE TABLE source_admission_legacy (
  group_id BIGINT NOT NULL,
  integration_id BIGINT NOT NULL,
  endpoint_id BIGINT NOT NULL REFERENCES integration_endpoints(id) ON DELETE CASCADE,
  address TEXT NOT NULL,
  resolved TEXT[],
  PRIMARY KEY (group_id, integration_id, endpoint_id),
  FOREIGN KEY (group_id, integration_id)
    REFERENCES recording_group_sources(group_id, integration_id) ON DELETE CASCADE
);

INSERT INTO source_admission_legacy (group_id, integration_id, endpoint_id, address)
SELECT s.group_id, s.integration_id, e.id, e.address
FROM recording_group_sources s
JOIN integration_endpoints e ON e.integration_id = s.integration_id
WHERE e.enabled;

CREATE FUNCTION invalidate_legacy_source_endpoint() RETURNS trigger AS $$
BEGIN
  IF NEW.address IS DISTINCT FROM OLD.address OR NEW.integration_id IS DISTINCT FROM OLD.integration_id
     OR (OLD.enabled AND NOT NEW.enabled) THEN
    DELETE FROM source_admission_legacy WHERE endpoint_id = OLD.id;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER source_admission_endpoint_changed
AFTER UPDATE ON integration_endpoints
FOR EACH ROW EXECUTE FUNCTION invalidate_legacy_source_endpoint();
