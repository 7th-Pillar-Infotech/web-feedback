-- v1.3: walkthroughs — one continuous screen recording with pins dropped along
-- the way. The walkthrough is a feedback row (kind='walkthrough', timeline JSON);
-- each pin is its own row pointing back at it (session_id, t_ms, t_end_ms).
-- Run once against an existing database:
--   npm run migrate:3          (remote)   /   npm run migrate:3:local
-- (Not idempotent: the ALTERs fail if the columns already exist.)
ALTER TABLE feedback ADD COLUMN kind TEXT;
ALTER TABLE feedback ADD COLUMN session_id INTEGER;
ALTER TABLE feedback ADD COLUMN t_ms INTEGER;
ALTER TABLE feedback ADD COLUMN t_end_ms INTEGER;
ALTER TABLE feedback ADD COLUMN timeline TEXT;
ALTER TABLE attachments ADD COLUMN t_ms INTEGER;
CREATE INDEX IF NOT EXISTS idx_feedback_session ON feedback (session_id);
