-- skiplec:statement
-- Chat conversations keep their row while in the trash; deleted_at marks them.
ALTER TABLE chat_conversations ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_chat_conversations_deleted_at
    ON chat_conversations (deleted_at) WHERE deleted_at IS NOT NULL;
