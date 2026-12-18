-- Two-step sign-in (a code from an authenticator app, RFC 6238) and sessions that can be ended.
--   totp_secret     the user's key, encrypted like integration secrets (services/secrets.js); set at enrolment
--   totp_enabled    true once the user has proved the app shows the right code
--   totp_last_step  the 30-second step of the last code accepted: a code is never accepted twice
--   totp_recovery   SHA-256 hashes of the one-time recovery codes not yet used
--   session_epoch   carried in every session; raising it ends all of the user's sessions (sign-out, a password
--                   change, an administrator's reset)
ALTER TABLE users ADD COLUMN totp_secret TEXT;
ALTER TABLE users ADD COLUMN totp_enabled BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE users ADD COLUMN totp_last_step BIGINT NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN totp_recovery JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE users ADD COLUMN session_epoch INTEGER NOT NULL DEFAULT 0;
