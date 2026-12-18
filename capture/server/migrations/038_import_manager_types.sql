-- An import manager can handle more than one integration type. The admin chooses which.
ALTER TABLE recorders ADD COLUMN IF NOT EXISTS import_types TEXT[];

UPDATE recorders
   SET import_types = ARRAY[import_type]
 WHERE role = 'importer' AND import_type IS NOT NULL
   AND (import_types IS NULL OR cardinality(import_types) = 0);

ALTER TABLE recorders DROP CONSTRAINT IF EXISTS recorders_import_types_check;
ALTER TABLE recorders ADD CONSTRAINT recorders_import_types_check
  CHECK (
    import_types IS NULL
    OR import_types <@ ARRAY['zoom', 'genesys_cloud', 'ms_teams', 'bloomberg']::text[]
  );
