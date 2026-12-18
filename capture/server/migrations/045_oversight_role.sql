-- Auden Oversight: one node role that reviews archived calls and takes transcription jobs.
-- The Auden Review node (role reviewer) becomes oversight. Retired roles stay valid for nodes that still use them.
ALTER TABLE recorders DROP CONSTRAINT IF EXISTS recorders_role_check;
ALTER TABLE recorders ADD CONSTRAINT recorders_role_check CHECK (role IN ('logger', 'router', 'importer', 'oversight', 'transcriber', 'reviewer'));
ALTER TABLE node_join_requests DROP CONSTRAINT IF EXISTS node_join_requests_role_check;
ALTER TABLE node_join_requests ADD CONSTRAINT node_join_requests_role_check CHECK (role IN ('logger', 'router', 'importer', 'oversight', 'transcriber', 'reviewer'));
UPDATE recorders SET role = 'oversight' WHERE role = 'reviewer';
