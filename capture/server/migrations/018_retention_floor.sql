-- MiFID II Art. 16(7): a recording cannot be retained for less than 5 years (1825 days).
-- Overrides on org units, lines and traders may still be stored below that; they are raised when
-- retention is applied (server/services/org.js). The applied value on recordings is constrained.
UPDATE recordings
   SET retention_days = 1825,
       retention_until = CASE WHEN status = 'purged' THEN retention_until ELSE start_time + INTERVAL '1825 days' END
 WHERE retention_days < 1825;

ALTER TABLE recordings ADD CONSTRAINT recordings_retention_floor CHECK (retention_days >= 1825);
