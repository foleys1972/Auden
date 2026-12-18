-- Evidence seals: every few minutes the console signs a Merkle tree of the recordings archived (or added to) since
-- the last seal, together with the head of the audit chain. Each seal carries the hash of the one before it.
-- A recording's hashes can then be proved to have existed, unchanged, when its seal was signed.
--
-- recordings.seal_pending marks what the next seal must cover. It is set by the database itself whenever a file is
-- added to a recording (a chat gaining a batch), so no code path can forget it. Existing recordings start pending
-- and are sealed, in batches, by the first passes after this migration.
ALTER TABLE recordings ADD COLUMN seal_pending BOOLEAN NOT NULL DEFAULT true;
CREATE INDEX recordings_seal_pending ON recordings (id) WHERE seal_pending;

CREATE FUNCTION recording_needs_seal() RETURNS trigger AS $$
BEGIN
  UPDATE recordings SET seal_pending = true WHERE id = NEW.recording_id AND NOT seal_pending;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER recording_streams_seal AFTER INSERT ON recording_streams
  FOR EACH ROW EXECUTE FUNCTION recording_needs_seal();

CREATE TABLE evidence_seals (
  seq        BIGINT PRIMARY KEY,           -- 1, 2, 3 … with no gaps
  at         TIMESTAMPTZ NOT NULL,
  payload    JSONB NOT NULL,               -- what was signed: seq, at, prevSealHash, count, merkleRoot, auditId, auditHash, keyId
  hash       TEXT NOT NULL,                -- SHA-256 of the payload (sorted keys); the next seal's prevSealHash
  signature  TEXT NOT NULL,                -- Ed25519 over the same bytes, base64
  key_id     TEXT NOT NULL,
  stored_at  TIMESTAMPTZ                   -- when a copy was written to the archive store (evidence-seals/)
);

-- the leaves of each seal's tree, in order. No foreign key: a seal outlives a test recording that is deleted.
CREATE TABLE evidence_seal_items (
  seal_seq     BIGINT NOT NULL REFERENCES evidence_seals(seq),
  position     INTEGER NOT NULL,
  recording_id BIGINT NOT NULL,
  leaf         TEXT NOT NULL,              -- leaf hash (hex) of the recording's uuid, manifest hash and file hashes
  PRIMARY KEY (seal_seq, position)
);
CREATE INDEX evidence_seal_items_recording ON evidence_seal_items (recording_id, seal_seq DESC);

-- every public key that has signed a seal. Keep a copy of each outside the console: that is what a seal is checked against.
CREATE TABLE evidence_seal_keys (
  key_id     TEXT PRIMARY KEY,
  public_pem TEXT NOT NULL,
  first_used TIMESTAMPTZ NOT NULL DEFAULT now()
);
