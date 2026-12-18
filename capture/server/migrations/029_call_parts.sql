-- A call moved between loggers (planned maintenance or failover) is archived in parts. The parts stay separate,
-- write-once recordings; call_group ties them so search, replay, download and export treat them as one call
-- (services/call-parts.js). Parts are linked by the move markers, never by the Call-ID alone (2N copies share it).
ALTER TABLE recordings ADD COLUMN call_group TEXT;
CREATE INDEX recordings_call_group ON recordings (call_group) WHERE call_group IS NOT NULL;

-- recordings made before the markers were kept: the logger a part continued from is in its segment text
UPDATE recordings
SET call_meta = call_meta || jsonb_build_object('moved_from_logger', (substring(call_meta->>'segment' from 'logger (\d+)'))::bigint)
WHERE call_meta->>'segment' ~ '^continued (after|from) logger \d+' AND NOT call_meta ? 'moved_from_logger';

-- link each continuing part with the part on the logger it came from, oldest first, so a chain shares one group
DO $$
DECLARE p RECORD; g TEXT;
BEGIN
  FOR p IN
    SELECT b.id AS b_id,
           (SELECT a.id FROM recordings a
             WHERE a.sip_call_id = b.sip_call_id AND a.integration_id IS NOT DISTINCT FROM b.integration_id
               AND a.recorder_id = (b.call_meta->>'moved_from_logger')::bigint
               AND a.start_time <= b.start_time AND a.start_time > b.start_time - interval '12 hours'
             ORDER BY a.start_time DESC LIMIT 1) AS a_id
    FROM recordings b WHERE b.call_meta ? 'moved_from_logger' AND b.sip_call_id IS NOT NULL ORDER BY b.start_time
  LOOP
    CONTINUE WHEN p.a_id IS NULL;
    SELECT coalesce(call_group, 'call:' || uuid::text) INTO g FROM recordings WHERE id = p.a_id;
    UPDATE recordings SET call_group = g WHERE id IN (p.a_id, p.b_id);
  END LOOP;
END $$;
