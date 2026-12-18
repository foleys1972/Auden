-- Sites, people's archive placement and retention, and UTC.
--
-- A site is an org unit of type 'site' (London, New York …). It now carries a time zone and an archive folder.
-- People belong to the site above them in the tree unless they are given another one (traders.site_unit_id).
-- New recordings are archived under <site folder>/<person login>/<site-local date>/<uuid>/, and record the site
-- and time zone used, so a call's local time (and the folder date) can always be explained.
ALTER TABLE org_units
  ADD COLUMN time_zone TEXT,
  ADD COLUMN archive_folder TEXT CHECK (archive_folder IS NULL OR archive_folder ~ '^[a-z0-9][a-z0-9._-]{0,62}$');
UPDATE org_units
   SET archive_folder = NULLIF(trim(both '-' from regexp_replace(lower(name), '[^a-z0-9]+', '-', 'g')), '')
 WHERE type = 'site' AND archive_folder IS NULL;
CREATE UNIQUE INDEX org_units_archive_folder ON org_units (archive_folder) WHERE archive_folder IS NOT NULL;

-- a person's own site (when it is not the one above them in the tree) and their own retention period
ALTER TABLE traders
  ADD COLUMN site_unit_id BIGINT REFERENCES org_units(id),
  ADD COLUMN retention_days INTEGER CHECK (retention_days IS NULL OR retention_days > 0);

-- the site and time zone a recording was archived under
ALTER TABLE recordings
  ADD COLUMN site_unit_id BIGINT REFERENCES org_units(id),
  ADD COLUMN time_zone TEXT;

-- Times are stored as UTC instants (every timestamp column is TIMESTAMPTZ). Run the database itself in UTC too, so
-- anything worked out inside it (days, dates) is UTC for every client. The console also sets it per connection.
DO $$
BEGIN
  EXECUTE format('ALTER DATABASE %I SET timezone TO %L', current_database(), 'UTC');
EXCEPTION WHEN insufficient_privilege THEN
  RAISE NOTICE 'not the database owner: the console still uses UTC on its own connections';
END $$;
