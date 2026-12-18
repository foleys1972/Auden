-- A PBX, SBC (AudioCodes and the rest) or CUCM node is put in maintenance on that system.
-- This console does not keep a maintenance mode for those servers.
UPDATE integration_endpoints e
SET mode = 'active', mode_reason = NULL, mode_set_by = NULL, mode_set_at = NULL, updated_at = now()
FROM integrations i
WHERE i.id = e.integration_id
  AND i.type IN ('sip', 'cisco_cucm')
  AND e.mode <> 'active';

UPDATE maintenance_windows w
SET status = 'cancelled'
WHERE w.target_type = 'endpoint'
  AND w.status IN ('scheduled', 'active')
  AND EXISTS (
    SELECT 1 FROM integration_endpoints e
    JOIN integrations i ON i.id = e.integration_id
    WHERE e.id = w.target_id AND i.type IN ('sip', 'cisco_cucm')
  );
