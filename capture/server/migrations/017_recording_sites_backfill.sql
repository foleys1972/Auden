-- Location (site) for recordings archived before sites were recorded: the person's own site, else the nearest site
-- above the recording's org unit, and that site's time zone where it has one. Only these database columns are
-- filled in; the archived files, their folders and the write-once manifests are not touched.
WITH RECURSIVE up AS (
  SELECT id AS unit, id AS cur, 0 AS depth FROM org_units
  UNION ALL
  SELECT up.unit, o.parent_id, up.depth + 1 FROM up JOIN org_units o ON o.id = up.cur WHERE o.parent_id IS NOT NULL
),
nearest AS (
  SELECT DISTINCT ON (up.unit) up.unit, o.id AS site_id
  FROM up JOIN org_units o ON o.id = up.cur
  WHERE o.type = 'site'
  ORDER BY up.unit, up.depth
)
UPDATE recordings r
   SET site_unit_id = COALESCE((SELECT t.site_unit_id FROM traders t WHERE t.id = r.trader_id), (SELECT n.site_id FROM nearest n WHERE n.unit = r.org_unit_id))
 WHERE r.site_unit_id IS NULL;

UPDATE recordings r
   SET time_zone = s.time_zone
  FROM org_units s
 WHERE s.id = r.site_unit_id AND r.time_zone IS NULL AND s.time_zone IS NOT NULL;
