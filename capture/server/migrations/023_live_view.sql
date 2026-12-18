-- Live view: watch calls being captured and newly archived voice, per integration.
-- Granted to the builtin roles that already replay. Auditor stays search-only, and custom
-- roles are left for an administrator to update. Administrator must hold it, because a role
-- can only be given permissions the editor holds.
UPDATE roles SET permissions = array_append(permissions, 'recordings.live'), updated_at = now()
WHERE builtin AND name IN ('Administrator', 'Compliance officer', 'Supervisor')
  AND NOT ('recordings.live' = ANY(permissions));
