-- skiplec:statement
-- Conversations remember their selected notes/courses and a per-conversation instruction.
ALTER TABLE chat_conversations ADD COLUMN IF NOT EXISTS resource_scope JSONB;

-- skiplec:statement
ALTER TABLE chat_conversations ADD COLUMN IF NOT EXISTS custom_instruction TEXT;

-- skiplec:statement
-- One custom chat instruction per user; request and conversation overrides take precedence.
CREATE TABLE IF NOT EXISTS chat_user_instructions (
    clerk_user_id TEXT PRIMARY KEY,
    instruction TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- skiplec:statement
-- Keep the instruction row tied to its account when auth_users is present,
-- matching the SQLAlchemy schema's foreign key and cascade.
DO $$
BEGIN
    IF to_regclass('auth_users') IS NOT NULL
       AND NOT EXISTS (
           SELECT 1
           FROM pg_constraint
           WHERE conname = 'chat_user_instructions_clerk_user_id_fkey'
             AND conrelid = 'chat_user_instructions'::regclass
       ) THEN
        ALTER TABLE chat_user_instructions
            ADD CONSTRAINT chat_user_instructions_clerk_user_id_fkey
            FOREIGN KEY (clerk_user_id)
            REFERENCES auth_users (clerk_user_id)
            ON DELETE CASCADE;
    END IF;
END $$;

-- skiplec:statement
-- Attachment reference lookups join chat_messages by its owner.
CREATE INDEX IF NOT EXISTS ix_chat_messages_clerk_user
    ON chat_messages (clerk_user_id);
