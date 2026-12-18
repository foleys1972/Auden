-- Cisco Built-in-Bridge calls come from Cisco phones through CUCM, not from dealerboard turrets. Their metadata
-- (devices, extensions, call references) comes with the call from CUCM; turret metadata feeds such as BT WBA
-- never carry them, so they are not "waiting to be enriched".
--   metadata_status 'source'  = metadata supplied by the call source itself; no turret metadata expected
--   channel 'cisco_bib'       = recorded through Cisco Built-in-Bridge (was labelled 'siprec')
ALTER TABLE recordings DROP CONSTRAINT recordings_metadata_status_check;
ALTER TABLE recordings ADD CONSTRAINT recordings_metadata_status_check CHECK (metadata_status IN ('siprec_only', 'enriched', 'source'));

-- recordings already archived from CUCM sources (the archived manifests are write-once and stay as they are)
UPDATE recordings r SET channel = 'cisco_bib', metadata_status = CASE WHEN r.metadata_status = 'siprec_only' THEN 'source' ELSE r.metadata_status END
FROM integrations i
WHERE i.id = r.integration_id AND i.type = 'cisco_cucm' AND r.channel = 'siprec';
