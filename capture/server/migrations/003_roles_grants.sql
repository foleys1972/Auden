-- Custom roles (named permission sets) and per-org-unit grants. A grant on a unit covers everything below it.
CREATE TABLE roles (
  id          BIGSERIAL PRIMARY KEY,
  name        TEXT NOT NULL,
  description TEXT,
  permissions TEXT[] NOT NULL DEFAULT '{}',
  builtin     BOOLEAN NOT NULL DEFAULT false,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX roles_name ON roles (lower(name));

CREATE TABLE user_grants (
  id          BIGSERIAL PRIMARY KEY,
  user_id     BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role_id     BIGINT NOT NULL REFERENCES roles(id) ON DELETE RESTRICT,
  org_unit_id BIGINT NOT NULL REFERENCES org_units(id) ON DELETE RESTRICT,
  created_by  BIGINT REFERENCES users(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, role_id, org_unit_id)
);
CREATE INDEX user_grants_user ON user_grants (user_id);

INSERT INTO roles (name, description, permissions, builtin) VALUES
  ('Administrator', 'Full control, including users, roles, settings and purge', ARRAY[
     'recordings.search','recordings.replay','recordings.transcript','recordings.download','recordings.review',
     'exports.create','exports.approve','exports.view','holds.view','holds.manage','audit.view',
     'archive.view','archive.manage','org.view','org.manage','users.manage','settings.view','settings.manage'], true),
  ('Compliance officer', 'Investigate: search, replay, download, export, legal holds, audit log', ARRAY[
     'recordings.search','recordings.replay','recordings.transcript','recordings.download','recordings.review',
     'exports.create','exports.approve','exports.view','holds.view','holds.manage','audit.view',
     'archive.view','org.view','settings.view'], true),
  ('Supervisor', 'Search, replay and review calls; no download or export', ARRAY[
     'recordings.search','recordings.replay','recordings.transcript','recordings.review','holds.view','org.view'], true),
  ('Auditor', 'Read-only oversight: call metadata, holds, exports and the audit log — no audio', ARRAY[
     'recordings.search','exports.view','holds.view','audit.view','archive.view','org.view','settings.view'], true);

-- carry existing users' fixed role + home unit over as one grant each
INSERT INTO user_grants (user_id, role_id, org_unit_id)
SELECT u.id, r.id, u.org_unit_id FROM users u
JOIN roles r ON r.name = CASE u.role WHEN 'admin' THEN 'Administrator' WHEN 'compliance' THEN 'Compliance officer'
                                     WHEN 'supervisor' THEN 'Supervisor' ELSE 'Auditor' END;

ALTER TABLE users DROP COLUMN role; -- access now comes only from grants; org_unit_id stays as the user's home unit

-- optional four-eyes approval before an export can be downloaded
ALTER TABLE exports
  ADD COLUMN approval_status TEXT NOT NULL DEFAULT 'not_required'
    CHECK (approval_status IN ('not_required', 'pending', 'approved', 'rejected')),
  ADD COLUMN decided_by    BIGINT REFERENCES users(id),
  ADD COLUMN decided_at    TIMESTAMPTZ,
  ADD COLUMN decision_note TEXT;
