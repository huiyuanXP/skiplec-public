-- skiplec:statement
CREATE TABLE IF NOT EXISTS chat_conversations (
    id TEXT PRIMARY KEY,
    clerk_user_id TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT 'New Chat',
    note_id TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_chat_conversations_clerk_updated
    ON chat_conversations (clerk_user_id, updated_at DESC);

-- skiplec:statement
CREATE TABLE IF NOT EXISTS chat_messages (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
    clerk_user_id TEXT NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    model TEXT,
    provider TEXT,
    quoted_text TEXT,
    extra_metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_chat_messages_conversation_created
    ON chat_messages (conversation_id, created_at ASC);
