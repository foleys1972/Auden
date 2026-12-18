-- Per-user "reviewed" marks on recordings (compliance review workflow). Changes are audited.
CREATE TABLE recording_reviews (
  recording_id BIGINT NOT NULL REFERENCES recordings(id) ON DELETE RESTRICT,
  user_id      BIGINT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  reviewed_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (recording_id, user_id)
);
CREATE INDEX recording_reviews_user ON recording_reviews (user_id);
