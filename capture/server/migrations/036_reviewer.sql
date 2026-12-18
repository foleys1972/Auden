-- Auden Review is a node, like a transcription server. It does not take SIP calls.
-- It reads archived calls and chats from this console for the org unit it was approved into.

ALTER TABLE recorders DROP CONSTRAINT IF EXISTS recorders_role_check;
ALTER TABLE recorders ADD CONSTRAINT recorders_role_check CHECK (role IN ('logger', 'router', 'importer', 'transcriber', 'reviewer'));

ALTER TABLE node_join_requests DROP CONSTRAINT IF EXISTS node_join_requests_role_check;
ALTER TABLE node_join_requests ADD CONSTRAINT node_join_requests_role_check CHECK (role IN ('logger', 'router', 'importer', 'transcriber', 'reviewer'));
