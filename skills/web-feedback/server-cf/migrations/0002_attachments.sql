-- v1.2: voice notes, screen recordings, uploaded files, and drawings.
-- Run once against an existing database:
--   npm run migrate:2          (remote)   /   npm run migrate:2:local
-- (Not idempotent: ALTER TABLE fails if has_drawing already exists — safe to
--  ignore that one error on a re-run.)
ALTER TABLE feedback ADD COLUMN has_drawing INTEGER;

CREATE TABLE IF NOT EXISTS attachments (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  feedback_id  INTEGER NOT NULL,
  kind         TEXT    NOT NULL,   -- 'audio' | 'video' | 'image' | 'file'
  name         TEXT,
  mime         TEXT,
  size         INTEGER,
  path         TEXT    NOT NULL,   -- "attachments/<key>" (bytes in R2)
  transcript   TEXT,               -- live speech transcript (audio/video)
  duration_ms  INTEGER,
  created_at   TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_attachments_feedback ON attachments (feedback_id);
