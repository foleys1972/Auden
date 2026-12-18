-- Auden Review preserves a case's calls with a legal hold. There is no Capture user
-- behind that request, so the hold can be placed without one. Retention does not
-- purge a recording while any active hold covers it.
ALTER TABLE legal_holds ALTER COLUMN created_by DROP NOT NULL;
