-- An import manager handles one integration type (Zoom, Teams, Genesys Cloud or Bloomberg).
-- Older import servers have no type and keep the integrations already assigned to them.
ALTER TABLE recorders ADD COLUMN IF NOT EXISTS import_type TEXT;
ALTER TABLE recorders DROP CONSTRAINT IF EXISTS recorders_import_type_check;
ALTER TABLE recorders ADD CONSTRAINT recorders_import_type_check
  CHECK (import_type IS NULL OR import_type IN ('zoom', 'genesys_cloud', 'ms_teams', 'bloomberg'));
