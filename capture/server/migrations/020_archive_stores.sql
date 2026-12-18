-- Recordings can live in more than one archive store: 'local' (the archive folder) or an S3 Object Lock bucket
-- named in config/local.json ("archiveStores"). Each recording remembers its store; the lock columns record what
-- the store has been told (COMPLIANCE retain-until, legal hold) so a background job can bring it in line.
ALTER TABLE recordings ADD COLUMN archive_store TEXT NOT NULL DEFAULT 'local';
ALTER TABLE recordings ADD COLUMN archive_lock_until TIMESTAMPTZ;
ALTER TABLE recordings ADD COLUMN archive_lock_hold BOOLEAN;
CREATE INDEX recordings_archive_lock ON recordings (id) WHERE archive_store <> 'local' AND status = 'archived';
